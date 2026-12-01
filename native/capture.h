#pragma once

#include <atomic>
#include <cstdint>
#include <memory>
#include <optional>
#include <string>

namespace selection_native {

// Text stays UTF-16 all the way from the operating system to N-API.
struct CaptureResult {
  std::string status = "error";
  std::u16string text;
  std::string method;
  std::string message;
  // Absent when untouched or when a newer external clipboard was preserved;
  // false means a restoration that was required actually failed.
  std::optional<bool> clipboardRestored;
};

// Captured synchronously when the hotkey is handled, before a previous native
// transaction may delay this request. Platform retains any opaque window token.
struct ForegroundContext {
  uintptr_t processId = 0;
  uintptr_t windowId = 0;
  std::shared_ptr<void> platform;
  std::string failureStatus;
  std::string failureMessage;
};

ForegroundContext SnapshotForegroundContext();
CaptureResult CaptureSelection(std::atomic_bool& cancelled, const ForegroundContext& foreground);
bool HasAccessibilityPermission();
bool RequestAccessibilityPermission();

}  // namespace selection_native
