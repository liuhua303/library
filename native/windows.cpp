#include "capture.h"
#include "clipboard-policy.h"

#include <windows.h>
#include <objbase.h>
#include <oleauto.h>
#include <UIAutomation.h>
#include <bcrypt.h>
#include <wrl/client.h>

#include <algorithm>
#include <chrono>
#include <cstring>
#include <cwctype>
#include <memory>
#include <thread>
#include <vector>

namespace selection_native {
namespace {
using Microsoft::WRL::ComPtr;
using Clock = std::chrono::steady_clock;
using namespace std::chrono_literals;

CaptureResult Failure(const char* status, const char* message) {
  CaptureResult result;
  result.status = status;
  result.message = message;
  return result;
}

struct WindowContext {
  HWND window = nullptr;
  DWORD process = 0;
  DWORD thread = 0;
  bool Current() const {
    DWORD pid = 0;
    const HWND current = GetForegroundWindow();
    if (current != window || !IsWindow(window)) return false;
    GetWindowThreadProcessId(current, &pid);
    return pid == process;
  }
};

struct HandleCloser { void operator()(void* handle) const { if (handle) CloseHandle(handle); } };
using ScopedHandle = std::unique_ptr<void, HandleCloser>;

std::optional<DWORD> Integrity(HANDLE process) {
  HANDLE rawToken = nullptr;
  if (!OpenProcessToken(process, TOKEN_QUERY, &rawToken)) return std::nullopt;
  ScopedHandle token(rawToken);
  DWORD bytes = 0;
  GetTokenInformation(token.get(), TokenIntegrityLevel, nullptr, 0, &bytes);
  if (bytes == 0) return std::nullopt;
  std::vector<uint8_t> buffer(bytes);
  if (!GetTokenInformation(token.get(), TokenIntegrityLevel, buffer.data(), bytes, &bytes)) return std::nullopt;
  const auto* label = reinterpret_cast<TOKEN_MANDATORY_LABEL*>(buffer.data());
  const UCHAR count = *GetSidSubAuthorityCount(label->Label.Sid);
  if (count == 0) return std::nullopt;
  return *GetSidSubAuthority(label->Label.Sid, count - 1);
}

bool NativePasswordField(const WindowContext& context) {
  GUITHREADINFO info{sizeof(GUITHREADINFO)};
  if (!GetGUIThreadInfo(context.thread, &info) || !info.hwndFocus) return false;
  wchar_t name[128]{};
  GetClassNameW(info.hwndFocus, name, 128);
  std::wstring className(name);
  std::transform(className.begin(), className.end(), className.begin(), towlower);
  return className.find(L"edit") != std::wstring::npos &&
      (GetWindowLongPtrW(info.hwndFocus, GWL_STYLE) & ES_PASSWORD) != 0;
}

struct AccessibilityAttempt {
  bool final = false;
  CaptureResult result;
};

AccessibilityAttempt ReadAccessibility(const WindowContext& context, std::atomic_bool& cancelled) {
  AccessibilityAttempt attempt;
  ComPtr<IUIAutomation2> automation;
  // CUIAutomation8, unlike the legacy class, guarantees the timeout interface.
  if (FAILED(CoCreateInstance(CLSID_CUIAutomation8, nullptr, CLSCTX_INPROC_SERVER,
      IID_PPV_ARGS(&automation)))) return attempt;
  if (FAILED(automation->put_ConnectionTimeout(700)) ||
      FAILED(automation->put_TransactionTimeout(700))) return attempt;
  const auto deadline = Clock::now() + 2200ms;
  ComPtr<IUIAutomationElement> focused;
  if (FAILED(automation->GetFocusedElement(&focused)) || !focused) return attempt;
  ComPtr<IUIAutomationTreeWalker> walker;
  automation->get_RawViewWalker(&walker);
  std::vector<ComPtr<IUIAutomationElement>> path;
  ComPtr<IUIAutomationElement> element = focused;
  bool inTarget = false;
  for (int depth = 0; element && depth < 10; ++depth) {
    if (cancelled || !context.Current() || Clock::now() >= deadline) return attempt;
    BOOL password = FALSE;
    if (SUCCEEDED(element->get_CurrentIsPassword(&password)) && password) {
      attempt.final = true;
      attempt.result = Failure("unsupported", "Secure text cannot be captured");
      return attempt;
    }
    int pid = 0;
    UIA_HWND nativeWindow = nullptr;
    element->get_CurrentProcessId(&pid);
    element->get_CurrentNativeWindowHandle(&nativeWindow);
    const HWND hwnd = reinterpret_cast<HWND>(nativeWindow);
    if (static_cast<DWORD>(pid) == context.process ||
        (hwnd && (hwnd == context.window || IsChild(context.window, hwnd)))) inTarget = true;
    path.push_back(element);
    if (hwnd == context.window || !walker) break;
    ComPtr<IUIAutomationElement> parent;
    if (FAILED(walker->GetParentElement(element.Get(), &parent))) break;
    element = std::move(parent);
  }
  if (!inTarget) return attempt;

  // Only the focused element and a bounded path of its ancestors are examined.
  // Never use Value/Name/document text as a substitute for an actual selection.
  for (const auto& candidate : path) {
    if (cancelled || !context.Current() || Clock::now() >= deadline) return attempt;
    ComPtr<IUIAutomationTextPattern> pattern;
    if (FAILED(candidate->GetCurrentPatternAs(UIA_TextPatternId, IID_PPV_ARGS(&pattern))) || !pattern) continue;
    ComPtr<IUIAutomationTextRangeArray> ranges;
    if (FAILED(pattern->GetSelection(&ranges)) || !ranges) continue;
    int count = 0;
    if (FAILED(ranges->get_Length(&count)) || count < 0 || count > 16) continue;
    std::u16string selected;
    bool readable = true;
    for (int index = 0; index < count; ++index) {
      if (cancelled || !context.Current() || Clock::now() >= deadline) return attempt;
      ComPtr<IUIAutomationTextRange> range;
      if (FAILED(ranges->GetElement(index, &range)) || !range) { readable = false; break; }
      int compare = 0;
      if (FAILED(range->CompareEndpoints(TextPatternRangeEndpoint_Start, range.Get(),
          TextPatternRangeEndpoint_End, &compare))) { readable = false; break; }
      if (compare == 0) continue;  // A caret is not selected text.
      BSTR text = nullptr;
      const HRESULT hr = range->GetText(static_cast<int>(kSelectionCharacterLimit + 1), &text);
      if (FAILED(hr)) { readable = false; break; }
      const UINT length = text ? SysStringLen(text) : 0;
      if (selected.size() + length + (selected.empty() || length == 0 ? 0 : 2) > kSelectionCharacterLimit) {
        if (text) SysFreeString(text);
        attempt.final = true;
        attempt.result = Failure("unsupported", "Selected text is too large");
        return attempt;
      }
      if (length != 0) {
        if (!selected.empty()) selected += u"\n\n";
        selected.append(reinterpret_cast<const char16_t*>(text), length);
      }
      if (text) SysFreeString(text);
    }
    if (!readable) continue;
    attempt.final = true;
    if (!HasVisibleText(selected)) {
      attempt.result = Failure("empty", "No text is selected");
    } else {
      attempt.result.status = "ok";
      attempt.result.text = std::move(selected);
      attempt.result.method = "accessibility";
    }
    return attempt;
  }
  return attempt;
}

class ClipboardLock {
 public:
  explicit ClipboardLock(HWND owner) : open_(OpenClipboard(owner) != FALSE) {}
  ~ClipboardLock() { if (open_) CloseClipboard(); }
  explicit operator bool() const { return open_; }
 private:
  bool open_;
};

struct GlobalMemory {
  HGLOBAL handle = nullptr;
  GlobalMemory() = default;
  GlobalMemory(const GlobalMemory&) = delete;
  GlobalMemory& operator=(const GlobalMemory&) = delete;
  GlobalMemory(GlobalMemory&& other) noexcept : handle(other.handle) { other.handle = nullptr; }
  GlobalMemory& operator=(GlobalMemory&& other) noexcept {
    if (handle) GlobalFree(handle);
    handle = other.handle;
    other.handle = nullptr;
    return *this;
  }
  ~GlobalMemory() { if (handle) GlobalFree(handle); }
  HGLOBAL Release() { const auto value = handle; handle = nullptr; return value; }
  bool Copy(const void* bytes, size_t size) {
    handle = GlobalAlloc(GMEM_MOVEABLE, size);
    if (!handle) return false;
    void* data = GlobalLock(handle);
    if (!data) return false;
    std::memcpy(data, bytes, size);
    GlobalUnlock(handle);
    return true;
  }
};

std::optional<std::vector<uint8_t>> ReadGlobal(UINT format, size_t limit) {
  const HANDLE handle = GetClipboardData(format);
  if (!handle) return std::nullopt;
  const SIZE_T size = GlobalSize(handle);
  if (size == 0 || size > limit) return std::nullopt;
  const void* data = GlobalLock(handle);
  if (!data) return std::nullopt;
  std::vector<uint8_t> bytes(size);
  std::memcpy(bytes.data(), data, size);
  GlobalUnlock(handle);
  return bytes;
}

struct SnapshotFormat {
  UINT format;
  std::vector<uint8_t> bytes;
  GlobalMemory restore;
};

struct OwnerWindow {
  HWND hwnd = nullptr;
  OwnerWindow() {
    const HINSTANCE instance = GetModuleHandleW(nullptr);
    WNDCLASSW windowClass{};
    windowClass.hInstance = instance;
    windowClass.lpfnWndProc = DefWindowProcW;
    windowClass.lpszClassName = L"YuejianSelectionClipboardOwner";
    RegisterClassW(&windowClass);
    hwnd = CreateWindowExW(0, windowClass.lpszClassName, L"", 0, 0, 0, 0, 0,
        HWND_MESSAGE, nullptr, instance, nullptr);
  }
  ~OwnerWindow() { if (hwnd) DestroyWindow(hwnd); }
};

class ClipboardTransaction {
 public:
  explicit ClipboardTransaction(HWND owner) : owner_(owner) {}
  ~ClipboardTransaction() { Restore(); }

  bool Snapshot() {
    ClipboardLock lock(owner_);
    if (!lock) return false;
    snapshotGeneration_ = GetClipboardSequenceNumber();
    if (snapshotGeneration_ == 0) return false;
    std::vector<UINT> formats;
    UINT format = 0;
    SetLastError(ERROR_SUCCESS);
    while ((format = EnumClipboardFormats(format)) != 0) {
      if (formats.size() >= 64) return false;
      wchar_t name[256]{};
      if (format >= 0xc000 && GetClipboardFormatNameW(format, name, 256) == 0) return false;
      if (!IsRestorableWindowsFormat(format, name)) return false;
      formats.push_back(format);
      SetLastError(ERROR_SUCCESS);
    }
    if (GetLastError() != ERROR_SUCCESS) return false;
    size_t total = 0;
    for (UINT current : formats) {
      auto bytes = ReadGlobal(current, kClipboardByteLimit - total);
      if (!bytes) return false;
      total += bytes->size();
      SnapshotFormat item{current, std::move(*bytes), {}};
      // All restore allocations are made before the clipboard is changed.
      if (!item.restore.Copy(item.bytes.data(), item.bytes.size())) return false;
      original_.push_back(std::move(item));
    }
    return snapshotGeneration_ == GetClipboardSequenceNumber();
  }

  bool Start(const WindowContext& context, std::atomic_bool& cancelled) {
    uint8_t random[16];
    if (BCryptGenRandom(nullptr, random, sizeof(random), BCRYPT_USE_SYSTEM_PREFERRED_RNG) != 0) return false;
    marker_ = u"Yuejian selection capture ";
    constexpr char16_t hex[] = u"0123456789abcdef";
    for (uint8_t c : random) { marker_.push_back(hex[c >> 4]); marker_.push_back(hex[c & 15]); }
    markerFormat_ = RegisterClipboardFormatW(L"Yuejian.SelectionCapture.Token");
    if (markerFormat_ == 0) return false;
    GlobalMemory plain, token;
    if (!plain.Copy(marker_.c_str(), (marker_.size() + 1) * sizeof(char16_t)) ||
        !token.Copy(random, sizeof(random))) return false;
    ClipboardLock lock(owner_);
    if (!lock || cancelled || !context.Current() ||
        snapshotGeneration_ != GetClipboardSequenceNumber()) return false;
    if (!EmptyClipboard()) return false;
    touched_ = true;
    ownership_.Claim(GetClipboardSequenceNumber());
    if (!SetClipboardData(CF_UNICODETEXT, plain.handle)) return false;
    plain.Release();
    ownership_.Claim(GetClipboardSequenceNumber());
    if (!SetClipboardData(markerFormat_, token.handle)) return false;
    token.Release();
    ownership_.Claim(GetClipboardSequenceNumber());
    return true;
  }

  enum class PollState { Waiting, Copied, Concurrent, Empty, Invalid };
  PollState Poll(const WindowContext& context, std::u16string& selected) {
    ClipboardLock lock(owner_);
    if (!lock) return PollState::Waiting;
    const DWORD sequence = GetClipboardSequenceNumber();
    if (sequence == 0) return PollState::Invalid;
    if (ownership_.MayRestore(sequence)) return PollState::Waiting;
    DWORD ownerProcess = 0;
    const HWND currentOwner = GetClipboardOwner();
    if (currentOwner) GetWindowThreadProcessId(currentOwner, &ownerProcess);
    if (ownerProcess != context.process) return PollState::Concurrent;
    if (IsClipboardFormatAvailable(markerFormat_)) return PollState::Waiting;
    // The target owns this new generation. Even malformed/empty copied data
    // must be restored on all exits, including cancellation.
    ownership_.Claim(sequence);
    if (!IsClipboardFormatAvailable(CF_UNICODETEXT)) return PollState::Empty;
    const auto bytes = ReadGlobal(CF_UNICODETEXT, kClipboardByteLimit);
    // Delayed rendering may advance the target's generation while servicing
    // GetClipboardData. Other writers are excluded by our clipboard lock.
    ownership_.Claim(GetClipboardSequenceNumber());
    if (!bytes) return PollState::Invalid;
    const auto decoded = DecodeClipboardUnicode(*bytes);
    if (!decoded) return PollState::Invalid;
    if (*decoded == marker_ || !HasVisibleText(*decoded)) return PollState::Empty;
    selected = *decoded;
    return PollState::Copied;
  }

  void Finish(CaptureResult& result) {
    Restore();
    if (touched_) result.clipboardRestored = restored_;
  }

 private:
  void Restore() {
    if (!touched_ || finished_) return;
    const auto deadline = Clock::now() + 500ms;
    do {
      {
        ClipboardLock lock(owner_);
        if (lock) {
          finished_ = true;
          if (!ownership_.MayRestore(GetClipboardSequenceNumber())) return;
          // Comparison and restoration occur under one clipboard lock. An
          // unrelated application's newer clipboard is never overwritten.
          restored_ = false;
          if (!EmptyClipboard()) return;
          restored_ = true;
          for (auto& item : original_) {
            if (!SetClipboardData(item.format, item.restore.handle)) {
              restored_ = false;
              break;
            }
            item.restore.Release();
          }
          return;
        }
      }
      std::this_thread::sleep_for(10ms);
    } while (Clock::now() < deadline);
    finished_ = true;
    restored_ = false;
  }

  HWND owner_;
  DWORD snapshotGeneration_ = 0;
  UINT markerFormat_ = 0;
  std::u16string marker_;
  ClipboardOwnership ownership_;
  std::vector<SnapshotFormat> original_;
  bool touched_ = false;
  bool finished_ = false;
  std::optional<bool> restored_;
};

bool KeyboardReleased() {
  // globalShortcut does not expose key-up. Wait for all held keyboard keys;
  // never fake a release for a key that the user is physically holding.
  for (int key = 8; key < 255; ++key) {
    if (GetAsyncKeyState(key) & 0x8000) return false;
  }
  return true;
}

bool SendCopy() {
  INPUT keys[4]{};
  const WORD codes[4] = {VK_CONTROL, 'C', 'C', VK_CONTROL};
  for (int index = 0; index < 4; ++index) {
    keys[index].type = INPUT_KEYBOARD;
    keys[index].ki.wVk = codes[index];
    if (index >= 2) keys[index].ki.dwFlags = KEYEVENTF_KEYUP;
  }
  const UINT sent = SendInput(4, keys, sizeof(INPUT));
  if (sent == 4) return true;
  // Only release keys from our own partially injected prefix.
  INPUT release[2]{};
  UINT count = 0;
  if (sent >= 2) { release[count] = keys[2]; ++count; }
  if (sent >= 1) { release[count] = keys[3]; ++count; }
  if (count) SendInput(count, release, sizeof(INPUT));
  return false;
}

CaptureResult ReadByCopy(const WindowContext& context, std::atomic_bool& cancelled) {
  const auto releaseDeadline = Clock::now() + 1800ms;
  while (!KeyboardReleased()) {
    if (cancelled) return Failure("cancelled", "Selection capture was cancelled");
    if (!context.Current()) return Failure("foreground-changed", "The active window changed");
    if (Clock::now() >= releaseDeadline) return Failure("timeout", "Release the shortcut keys and try again");
    std::this_thread::sleep_for(10ms);
  }
  if (cancelled) return Failure("cancelled", "Selection capture was cancelled");
  if (!context.Current()) return Failure("foreground-changed", "The active window changed");
  OwnerWindow owner;
  if (!owner.hwnd) return Failure("error", "Could not create clipboard transaction");
  ClipboardTransaction transaction(owner.hwnd);
  if (!transaction.Snapshot()) return Failure("clipboard-unavailable", "The clipboard cannot be fully preserved");
  CaptureResult result;
  result.method = "copy";
  if (!transaction.Start(context, cancelled)) {
    result.status = cancelled ? "cancelled" : context.Current() ? "clipboard-unavailable" : "foreground-changed";
    result.message = "Selection capture could not start";
    transaction.Finish(result);
    return result;
  }
  if (cancelled || !context.Current()) {
    result.status = cancelled ? "cancelled" : "foreground-changed";
  } else if (!KeyboardReleased()) {
    result.status = "cancelled";
    result.message = "Keyboard state changed during capture";
  } else if (!SendCopy()) {
    result.status = "permission";
    result.message = "The active application did not accept Copy";
  } else {
    const auto deadline = Clock::now() + 1500ms;
    bool cancelledDuringCopy = false;
    bool foregroundChangedDuringCopy = false;
    result.status = "timeout";
    result.message = "The active application did not provide copied text";
    while (Clock::now() < deadline) {
      // Once Copy has been injected it can reach the target after cancellation.
      // Drain its bounded response before restoring; immediately restoring the
      // marker would allow a late Copy to overwrite the restored original.
      cancelledDuringCopy = cancelledDuringCopy || cancelled.load();
      foregroundChangedDuringCopy = foregroundChangedDuringCopy || !context.Current();
      std::u16string selected;
      const auto state = transaction.Poll(context, selected);
      if (state == ClipboardTransaction::PollState::Copied) {
        result.status = "ok";
        result.message.clear();
        result.text = std::move(selected);
        break;
      }
      if (state == ClipboardTransaction::PollState::Concurrent) {
        result.status = "clipboard-unavailable";
        result.message = "The clipboard changed during capture";
        break;
      }
      if (state == ClipboardTransaction::PollState::Empty || state == ClipboardTransaction::PollState::Invalid) {
        result.status = state == ClipboardTransaction::PollState::Empty ? "empty" : "unsupported";
        result.message = "The active application did not provide selected text";
        break;
      }
      std::this_thread::sleep_for(10ms);
    }
    if (cancelledDuringCopy || foregroundChangedDuringCopy) {
      result.status = cancelledDuringCopy ? "cancelled" : "foreground-changed";
      result.text.clear();
    }
  }
  transaction.Finish(result);
  if (cancelled || !context.Current()) {
    result.status = cancelled ? "cancelled" : "foreground-changed";
    result.text.clear();
  }
  return result;
}

CaptureResult CaptureOnMta(std::atomic_bool& cancelled, const ForegroundContext& foreground) {
  if (cancelled) return Failure("cancelled", "Selection capture was cancelled");
  WindowContext context;
  context.window = reinterpret_cast<HWND>(foreground.windowId);
  context.process = static_cast<DWORD>(foreground.processId);
  if (!context.Current()) return Failure("foreground-changed", "The active window changed");
  DWORD currentPid = 0;
  context.thread = GetWindowThreadProcessId(context.window, &currentPid);
  if (!context.thread || currentPid != context.process) {
    return Failure("foreground-changed", "The active window changed");
  }
  if (context.process == 0 || context.process == GetCurrentProcessId()) {
    return Failure("unsupported", "Select text in another application");
  }
  ScopedHandle target(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, context.process));
  if (!target) return Failure("permission", "The active application cannot be inspected");
  const auto targetIntegrity = Integrity(target.get());
  const auto ownIntegrity = Integrity(GetCurrentProcess());
  if (!targetIntegrity || !ownIntegrity || *targetIntegrity > *ownIntegrity) {
    return Failure("permission", "Elevated or protected applications are not supported");
  }
  if (NativePasswordField(context)) return Failure("unsupported", "Secure text cannot be captured");
  const HRESULT initialized = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
  if (FAILED(initialized)) return Failure("error", "Could not initialize accessibility capture");
  struct ComCleanup { ~ComCleanup() { CoUninitialize(); } } comCleanup;
  auto accessible = ReadAccessibility(context, cancelled);
  if (cancelled) return Failure("cancelled", "Selection capture was cancelled");
  if (!context.Current()) return Failure("foreground-changed", "The active window changed");
  if (accessible.final) return accessible.result;
  // Internal live-UIA verification must never fall through to the real user's
  // clipboard. This adds no renderer/product API and needs both explicit flags.
  wchar_t testMode[2]{}, accessibilityOnly[2]{};
  if (GetEnvironmentVariableW(L"APP_TEST_MODE", testMode, 2) == 1 && testMode[0] == L'1' &&
      GetEnvironmentVariableW(L"SELECTION_ACCESSIBILITY_ONLY", accessibilityOnly, 2) == 1 && accessibilityOnly[0] == L'1') {
    return Failure("unsupported", "Copy fallback disabled for live accessibility verification");
  }
  return ReadByCopy(context, cancelled);
}
}  // namespace

ForegroundContext SnapshotForegroundContext() {
  ForegroundContext context;
  const HWND window = GetForegroundWindow();
  DWORD pid = 0;
  if (!window || !GetWindowThreadProcessId(window, &pid) || pid == 0) {
    context.failureStatus = "empty";
    context.failureMessage = "No active application";
  } else if (pid == GetCurrentProcessId()) {
    context.failureStatus = "unsupported";
    context.failureMessage = "Select text in another application";
  } else {
    context.processId = pid;
    context.windowId = reinterpret_cast<uintptr_t>(window);
  }
  return context;
}

CaptureResult CaptureSelection(std::atomic_bool& cancelled, const ForegroundContext& foreground) {
  // A dedicated thread guarantees MTA even if another addon initialized COM
  // differently on a shared libuv worker. Nothing here runs on Electron's UI.
  CaptureResult result;
  std::thread worker([&] {
    try { result = CaptureOnMta(cancelled, foreground); }
    catch (...) { result = Failure("error", "Native selection capture failed"); }
  });
  worker.join();
  return result;
}

bool HasAccessibilityPermission() { return true; }
bool RequestAccessibilityPermission() { return true; }
}  // namespace selection_native
