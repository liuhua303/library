#include <node_api.h>

#include <cmath>
#include <cstdint>
#include <memory>
#include <mutex>
#include <unordered_map>

#include "capture.h"

namespace {
struct CaptureJob;
struct AddonState {
  std::mutex jobsMutex;
  std::mutex captureMutex;
  std::unordered_map<uint64_t, std::weak_ptr<CaptureJob>> jobs;
  std::atomic_bool closing{false};
};

struct CaptureJob {
  uint64_t id;
  std::shared_ptr<AddonState> state;
  std::atomic_bool cancelled{false};
  selection_native::ForegroundContext foreground;
  selection_native::CaptureResult result;
};

struct AsyncCapture {
  napi_async_work work = nullptr;
  napi_deferred deferred = nullptr;
  std::shared_ptr<CaptureJob> job;
};

bool ReadId(napi_env env, napi_callback_info info, uint64_t& id) {
  size_t count = 1;
  napi_value arg;
  double number = 0;
  if (napi_get_cb_info(env, info, &count, &arg, nullptr, nullptr) != napi_ok ||
      count != 1 || napi_get_value_double(env, arg, &number) != napi_ok ||
      !std::isfinite(number) || number < 0 || number > 9007199254740991.0 ||
      std::floor(number) != number) {
    napi_throw_type_error(env, nullptr, "requestId must be a non-negative safe integer");
    return false;
  }
  id = static_cast<uint64_t>(number);
  return true;
}

std::shared_ptr<AddonState> GetState(napi_env env) {
  void* data = nullptr;
  if (napi_get_instance_data(env, &data) != napi_ok || !data) return nullptr;
  return *static_cast<std::shared_ptr<AddonState>*>(data);
}

void SetString(napi_env env, napi_value object, const char* name,
               const std::string& value) {
  napi_value property;
  napi_create_string_utf8(env, value.data(), value.size(), &property);
  napi_set_named_property(env, object, name, property);
}

void Execute(napi_env, void* raw) {
  auto* capture = static_cast<AsyncCapture*>(raw);
  const auto& job = capture->job;
  // A cancelled earlier capture must finish its clipboard restoration before the
  // next one can take ownership. Never run two clipboard transactions together.
  std::lock_guard<std::mutex> lock(job->state->captureMutex);
  if (job->cancelled || job->state->closing) {
    job->result.status = "cancelled";
    return;
  }
  try {
    if (!job->foreground.failureStatus.empty()) {
      job->result.status = job->foreground.failureStatus;
      job->result.message = job->foreground.failureMessage;
    } else {
      job->result = selection_native::CaptureSelection(job->cancelled, job->foreground);
    }
  } catch (...) {
    job->result = {};
    job->result.status = "error";
    job->result.message = "Native selection capture failed";
  }
}

void Complete(napi_env env, napi_status status, void* raw) {
  std::unique_ptr<AsyncCapture> capture(static_cast<AsyncCapture*>(raw));
  const auto& job = capture->job;
  {
    std::lock_guard<std::mutex> lock(job->state->jobsMutex);
    const auto it = job->state->jobs.find(job->id);
    if (it != job->state->jobs.end() && it->second.lock() == job) {
      job->state->jobs.erase(it);
    }
  }
  if (status != napi_ok || job->cancelled || job->state->closing) {
    // Keep the restoration outcome even when a successfully copied result is
    // superseded. Its selected text must never reach a newer request.
    job->result.status = "cancelled";
    job->result.text.clear();
  }
  napi_value result;
  napi_create_object(env, &result);
  SetString(env, result, "status", job->result.status);
  if (job->result.status == "ok") {
    napi_value text;
    napi_create_string_utf16(env, job->result.text.data(), job->result.text.size(), &text);
    napi_set_named_property(env, result, "text", text);
  }
  if (!job->result.method.empty()) SetString(env, result, "method", job->result.method);
  if (!job->result.message.empty()) SetString(env, result, "message", job->result.message);
  if (job->result.clipboardRestored.has_value()) {
    napi_value restored;
    napi_get_boolean(env, *job->result.clipboardRestored, &restored);
    napi_set_named_property(env, result, "clipboardRestored", restored);
  }
  napi_resolve_deferred(env, capture->deferred, result);
  napi_delete_async_work(env, capture->work);
}

napi_value Capture(napi_env env, napi_callback_info info) {
  uint64_t id;
  if (!ReadId(env, info, id)) return nullptr;
  auto state = GetState(env);
  if (!state || state->closing) {
    napi_throw_error(env, nullptr, "Selection capture is shutting down");
    return nullptr;
  }
  auto job = std::make_shared<CaptureJob>();
  job->id = id;
  job->state = state;
  try {
    job->foreground = selection_native::SnapshotForegroundContext();
  } catch (...) {
    job->foreground.failureStatus = "error";
    job->foreground.failureMessage = "Could not identify the active window";
  }
  {
    std::lock_guard<std::mutex> lock(state->jobsMutex);
    for (auto& entry : state->jobs) {
      if (auto previous = entry.second.lock()) previous->cancelled = true;
    }
    state->jobs[id] = job;
  }
  auto capture = std::make_unique<AsyncCapture>();
  capture->job = std::move(job);
  napi_value promise;
  napi_value resource;
  napi_create_string_utf8(env, "external-selection", NAPI_AUTO_LENGTH, &resource);
  napi_status status = napi_create_promise(env, &capture->deferred, &promise);
  if (status == napi_ok) status = napi_create_async_work(env, nullptr, resource,
      Execute, Complete, capture.get(), &capture->work);
  if (status == napi_ok) status = napi_queue_async_work(env, capture->work);
  if (status != napi_ok) {
    if (capture->work) napi_delete_async_work(env, capture->work);
    std::lock_guard<std::mutex> lock(state->jobsMutex);
    state->jobs.erase(id);
    napi_throw_error(env, nullptr, "Could not schedule selection capture");
    return nullptr;
  }
  capture.release();
  return promise;
}

napi_value Cancel(napi_env env, napi_callback_info info) {
  uint64_t id;
  if (!ReadId(env, info, id)) return nullptr;
  if (auto state = GetState(env)) {
    std::lock_guard<std::mutex> lock(state->jobsMutex);
    const auto it = state->jobs.find(id);
    if (it != state->jobs.end()) {
      if (auto job = it->second.lock()) job->cancelled = true;
    }
  }
  napi_value undefined;
  napi_get_undefined(env, &undefined);
  return undefined;
}

napi_value HasPermission(napi_env env, napi_callback_info) {
  napi_value result;
  napi_get_boolean(env, selection_native::HasAccessibilityPermission(), &result);
  return result;
}

napi_value RequestPermission(napi_env env, napi_callback_info) {
  napi_value result;
  napi_get_boolean(env, selection_native::RequestAccessibilityPermission(), &result);
  return result;
}

void Finalize(napi_env, void* data, void*) {
  std::unique_ptr<std::shared_ptr<AddonState>> holder(
      static_cast<std::shared_ptr<AddonState>*>(data));
  (*holder)->closing = true;
  std::lock_guard<std::mutex> lock((*holder)->jobsMutex);
  for (auto& entry : (*holder)->jobs) {
    if (auto job = entry.second.lock()) job->cancelled = true;
  }
}

napi_value Init(napi_env env, napi_value exports) {
  auto* state = new std::shared_ptr<AddonState>(std::make_shared<AddonState>());
  napi_set_instance_data(env, state, Finalize, nullptr);
  const napi_property_descriptor properties[] = {
    {"captureSelection", nullptr, Capture, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"cancelCapture", nullptr, Cancel, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"hasAccessibilityPermission", nullptr, HasPermission, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"requestAccessibilityPermission", nullptr, RequestPermission, nullptr, nullptr, nullptr, napi_default, nullptr},
  };
  napi_define_properties(env, exports, sizeof(properties) / sizeof(properties[0]), properties);
  return exports;
}
}  // namespace

NAPI_MODULE(NODE_GYP_MODULE_NAME, Init)
