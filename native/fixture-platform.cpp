// Linked only into selection_fixture.node. It exercises the real N-API async
// wrapper without calling any accessibility, keyboard or clipboard OS API.
#include "capture.h"

#include <chrono>
#include <thread>

namespace selection_native {
ForegroundContext SnapshotForegroundContext() {
  ForegroundContext context;
  context.processId = 1;
  context.windowId = 2;
  return context;
}
CaptureResult CaptureSelection(std::atomic_bool& cancelled, const ForegroundContext& foreground) {
  if (foreground.processId != 1 || foreground.windowId != 2) {
    CaptureResult invalid;
    invalid.status = "foreground-changed";
    return invalid;
  }
  for (int step = 0; step < 20; ++step) {
    if (cancelled) {
      CaptureResult result;
      result.status = "cancelled";
      return result;
    }
    std::this_thread::sleep_for(std::chrono::milliseconds(1));
  }
  CaptureResult result;
  result.status = "ok";
  result.text = u"English\n日本語😀";
  result.method = "accessibility";
  return result;
}
bool HasAccessibilityPermission() { return true; }
bool RequestAccessibilityPermission() { return false; }
}  // namespace selection_native
