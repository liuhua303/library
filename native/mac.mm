#include "capture.h"
#include "mac-policy.h"

#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>
#import <CoreGraphics/CoreGraphics.h>

#include <algorithm>
#include <chrono>
#include <cstdint>
#include <limits>
#include <thread>
#include <unistd.h>
#include <utility>
#include <vector>

namespace selection_native {
namespace {

using Clock = std::chrono::steady_clock;
constexpr size_t kMaximumSelectionUnits = 8000;
constexpr NSUInteger kMaximumSnapshotBytes = 64 * 1024 * 1024;
constexpr CFTimeInterval kAXCallTimeout = 0.18;
NSString* const kNonceType = @"com.yuejian.selection-copy.nonce";

template <typename T>
class ScopedCF {
 public:
  explicit ScopedCF(T value = nullptr) : value_(value) {}
  ~ScopedCF() { if (value_) CFRelease(value_); }
  ScopedCF(const ScopedCF&) = delete;
  ScopedCF& operator=(const ScopedCF&) = delete;
  ScopedCF(ScopedCF&& other) noexcept : value_(other.release()) {}
  ScopedCF& operator=(ScopedCF&& other) noexcept {
    if (this != &other) reset(other.release());
    return *this;
  }
  T get() const { return value_; }
  T release() { T result = value_; value_ = nullptr; return result; }
  void reset(T value = nullptr) {
    if (value_) CFRelease(value_);
    value_ = value;
  }
 private:
  T value_;
};

CaptureResult Failure(const char* status, const char* message) {
  CaptureResult result;
  result.status = status;
  result.message = message;
  return result;
}

ScopedCF<CFTypeRef> Attribute(AXUIElementRef element, CFStringRef name) {
  CFTypeRef value = nullptr;
  if (element && AXUIElementCopyAttributeValue(element, name, &value) == kAXErrorSuccess) {
    return ScopedCF<CFTypeRef>(value);
  }
  if (value) CFRelease(value);
  return ScopedCF<CFTypeRef>();
}

ScopedCF<AXUIElementRef> ElementAttribute(AXUIElementRef element, CFStringRef name) {
  auto value = Attribute(element, name);
  if (value.get() && CFGetTypeID(value.get()) == AXUIElementGetTypeID()) {
    auto result = (AXUIElementRef)value.release();
    AXUIElementSetMessagingTimeout(result, kAXCallTimeout);
    return ScopedCF<AXUIElementRef>(result);
  }
  return ScopedCF<AXUIElementRef>();
}

std::u16string Text(CFStringRef value) {
  const CFIndex length = CFStringGetLength(value);
  std::u16string result(static_cast<size_t>(length), u'\0');
  if (length) CFStringGetCharacters(value, CFRangeMake(0, length),
                                  reinterpret_cast<UniChar*>(result.data()));
  return result;
}

bool HasText(NSString* value) {
  return value && [value rangeOfCharacterFromSet:
      [[NSCharacterSet whitespaceAndNewlineCharacterSet] invertedSet]].location != NSNotFound;
}

pid_t FrontmostPid() {
  NSRunningApplication* front = [[NSWorkspace sharedWorkspace] frontmostApplication];
  return front ? front.processIdentifier : 0;
}

CGWindowID FrontmostWindow(pid_t pid) {
  // Public WindowServer metadata includes owner PID/window identity even when
  // window titles/content are unavailable without Screen Recording permission.
  ScopedCF<CFArrayRef> windows(CGWindowListCopyWindowInfo(
      static_cast<CGWindowListOption>(kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements),
      kCGNullWindowID));
  if (!windows.get()) return kCGNullWindowID;
  const CFIndex count = CFArrayGetCount(windows.get());
  for (CFIndex index = 0; index < count; ++index) {
    CFTypeRef value = CFArrayGetValueAtIndex(windows.get(), index);
    if (!value || CFGetTypeID(value) != CFDictionaryGetTypeID()) continue;
    CFDictionaryRef info = (CFDictionaryRef)value;
    auto number = [info](CFStringRef key, int64_t& output) {
      CFTypeRef item = CFDictionaryGetValue(info, key);
      return item && CFGetTypeID(item) == CFNumberGetTypeID()
          && CFNumberGetValue((CFNumberRef)item, kCFNumberSInt64Type, &output);
    };
    int64_t owner = 0;
    int64_t layer = -1;
    int64_t identifier = 0;
    if (!number(kCGWindowOwnerPID, owner) || owner != pid
        || !number(kCGWindowLayer, layer) || layer != 0
        || !number(kCGWindowNumber, identifier) || identifier <= 0
        || identifier > std::numeric_limits<CGWindowID>::max()) continue;
    CFTypeRef rawBounds = CFDictionaryGetValue(info, kCGWindowBounds);
    CGRect bounds;
    if (!rawBounds || CFGetTypeID(rawBounds) != CFDictionaryGetTypeID()
        || !CGRectMakeWithDictionaryRepresentation((CFDictionaryRef)rawBounds, &bounds)
        || CGRectIsEmpty(bounds)) continue;
    return static_cast<CGWindowID>(identifier);
  }
  return kCGNullWindowID;
}

bool SameSource(pid_t pid, CGWindowID identifier, AXUIElementRef application, AXUIElementRef window) {
  if (pid <= 0 || FrontmostPid() != pid) return false;
  if (identifier == kCGNullWindowID || FrontmostWindow(pid) != identifier) return false;
  if (!window) return true;
  auto currentWindow = ElementAttribute(application, kAXFocusedWindowAttribute);
  return currentWindow.get() && CFEqual(window, currentWindow.get());
}

bool ProtectedElement(AXUIElementRef element) {
  auto subrole = Attribute(element, kAXSubroleAttribute);
  return subrole.get() && CFGetTypeID(subrole.get()) == CFStringGetTypeID()
      && CFEqual(subrole.get(), kAXSecureTextFieldSubrole);
}

enum class ReadState { unavailable, empty, selected, incomplete, oversized, protectedText };
struct DirectSelection {
  ReadState state = ReadState::unavailable;
  std::u16string text;
};

bool ReadRange(CFTypeRef value, CFRange& range) {
  return value && CFGetTypeID(value) == AXValueGetTypeID()
      && AXValueGetType((AXValueRef)value) == kAXValueCFRangeType
      && AXValueGetValue((AXValueRef)value, static_cast<AXValueType>(kAXValueCFRangeType), &range)
      && range.location >= 0 && range.length >= 0;
}

DirectSelection ReadElement(AXUIElementRef element, std::atomic_bool& cancelled,
                            Clock::time_point deadline) {
  if (ProtectedElement(element)) return {ReadState::protectedText, {}};
  if (cancelled.load() || Clock::now() >= deadline) return {};

  std::vector<CFRange> ranges;
  auto multiple = Attribute(element, kAXSelectedTextRangesAttribute);
  if (multiple.get()) {
    if (CFGetTypeID(multiple.get()) != CFArrayGetTypeID()) return {ReadState::incomplete, {}};
    CFArrayRef array = (CFArrayRef)multiple.get();
    const CFIndex count = CFArrayGetCount(array);
    if (count > 128) return {ReadState::incomplete, {}};
    for (CFIndex index = 0; index < count; ++index) {
      CFRange range;
      if (!ReadRange(CFArrayGetValueAtIndex(array, index), range)) {
        return {ReadState::incomplete, {}};
      }
      ranges.push_back(range);
    }
    if (ranges.empty()) return {ReadState::empty, {}};
  } else {
    auto single = Attribute(element, kAXSelectedTextRangeAttribute);
    if (single.get()) {
      CFRange range;
      if (!ReadRange(single.get(), range)) return {ReadState::incomplete, {}};
      ranges.push_back(range);
    }
  }

  if (!ranges.empty()) {
    std::sort(ranges.begin(), ranges.end(), [](const CFRange& left, const CFRange& right) {
      return left.location < right.location;
    });
    size_t totalLength = 0;
    CFIndex previousEnd = 0;
    bool first = true;
    for (const auto& range : ranges) {
      if (static_cast<uint64_t>(range.length) > kMaximumSelectionUnits
          || totalLength > kMaximumSelectionUnits - static_cast<size_t>(range.length)) {
        return {ReadState::oversized, {}};
      }
      if (!first && range.location < previousEnd) return {ReadState::incomplete, {}};
      if (range.location > std::numeric_limits<CFIndex>::max() - range.length) {
        return {ReadState::incomplete, {}};
      }
      previousEnd = range.location + range.length;
      totalLength += static_cast<size_t>(range.length);
      first = false;
    }
    if (!totalLength) return {ReadState::empty, {}};

    // Read every selected range, rather than accepting AXSelectedText from only
    // the first range of a noncontiguous selection.
    std::u16string selected;
    bool complete = true;
    for (const auto& range : ranges) {
      if (!range.length) continue;
      if (cancelled.load() || Clock::now() >= deadline) return {};
      ScopedCF<AXValueRef> parameter(AXValueCreate(static_cast<AXValueType>(kAXValueCFRangeType), &range));
      CFTypeRef raw = nullptr;
      const AXError error = AXUIElementCopyParameterizedAttributeValue(element,
          kAXStringForRangeParameterizedAttribute, parameter.get(), &raw);
      ScopedCF<CFTypeRef> value(raw);
      if (error != kAXErrorSuccess || !value.get()
          || CFGetTypeID(value.get()) != CFStringGetTypeID()
          || CFStringGetLength((CFStringRef)value.get()) != range.length) {
        complete = false;
        break;
      }
      if (!selected.empty()) selected += u"\n\n";
      selected += Text((CFStringRef)value.get());
    }
    if (complete) return {ReadState::selected, std::move(selected)};

    // A single range can also be represented by AXSelectedText. Verify its
    // complete UTF-16 length; never accept one range as the whole multi-range selection.
    if (ranges.size() != 1) return {ReadState::incomplete, {}};
    auto value = Attribute(element, kAXSelectedTextAttribute);
    if (value.get() && CFGetTypeID(value.get()) == CFStringGetTypeID()
        && CFStringGetLength((CFStringRef)value.get()) == ranges[0].length) {
      return {ReadState::selected, Text((CFStringRef)value.get())};
    }
    return {ReadState::incomplete, {}};
  }

  auto value = Attribute(element, kAXSelectedTextAttribute);
  if (!value.get() || CFGetTypeID(value.get()) != CFStringGetTypeID()) return {};
  const CFIndex length = CFStringGetLength((CFStringRef)value.get());
  if (length > static_cast<CFIndex>(kMaximumSelectionUnits)) return {ReadState::oversized, {}};
  if (!HasText((__bridge NSString*)value.get())) return {ReadState::empty, {}};
  return {ReadState::selected, Text((CFStringRef)value.get())};
}

bool ModifiersReleased() {
  // Both left/right Command, Option, Control and Shift, plus C. Caps Lock is a
  // toggle and must not prevent translation. No physical modifier is released by us.
  constexpr CGKeyCode keys[] = {54, 55, 56, 60, 58, 61, 59, 62, 63, 8};
  for (CGKeyCode key : keys) {
    if (CGEventSourceKeyState(kCGEventSourceStateCombinedSessionState, key)) return false;
  }
  return true;
}

bool PostCopy() {
  ScopedCF<CGEventSourceRef> source(CGEventSourceCreate(kCGEventSourceStatePrivate));
  if (!source.get()) return false;
  CGEventSourceSetLocalEventsSuppressionInterval(source.get(), 0);
  ScopedCF<CGEventRef> commandDown(CGEventCreateKeyboardEvent(source.get(), 55, true));
  ScopedCF<CGEventRef> cDown(CGEventCreateKeyboardEvent(source.get(), 8, true));
  ScopedCF<CGEventRef> cUp(CGEventCreateKeyboardEvent(source.get(), 8, false));
  ScopedCF<CGEventRef> commandUp(CGEventCreateKeyboardEvent(source.get(), 55, false));
  if (!commandDown.get() || !cDown.get() || !cUp.get() || !commandUp.get()) return false;
  CGEventSetFlags(commandDown.get(), kCGEventFlagMaskCommand);
  CGEventSetFlags(cDown.get(), kCGEventFlagMaskCommand);
  CGEventSetFlags(cUp.get(), kCGEventFlagMaskCommand);
  CGEventSetFlags(commandUp.get(), 0);
  // Always post all key-up events as well, even when cancellation arrives here.
  for (CGEventRef event : {commandDown.get(), cDown.get(), cUp.get(), commandUp.get()}) {
    CGEventPost(kCGHIDEventTap, event);
  }
  return true;
}

class ClipboardTransaction {
 public:
  explicit ClipboardTransaction(NSPasteboard* board) : board_(board) {}
  ~ClipboardTransaction() {
    if (!finished_) {
      CaptureResult ignored;
      Restore(ignored);
    }
  }

  bool Snapshot(std::atomic_bool& cancelled, Clock::time_point deadline) {
    MacPasteboardAccess access = MacPasteboardAccess::implicitAllow;
    if (@available(macOS 15.4, *)) {
      switch (board_.accessBehavior) {
        case NSPasteboardAccessBehaviorAlwaysAllow: access = MacPasteboardAccess::alwaysAllow; break;
        case NSPasteboardAccessBehaviorAlwaysDeny: access = MacPasteboardAccess::deny; break;
        default: access = MacPasteboardAccess::ask; break;
      }
    }
    if (access == MacPasteboardAccess::deny) return false;
    const NSInteger before = board_.changeCount;
    NSArray<NSPasteboardItem*>* items = board_.pasteboardItems;
    if (items.count > 256) return false;
    if (!MaySnapshotMacClipboard(items.count, board_.types.count != 0, access)) return false;
    NSMutableArray<NSPasteboardItem*>* snapshot = [NSMutableArray arrayWithCapacity:items.count];
    NSUInteger totalBytes = 0;
    for (NSPasteboardItem* item in items) {
      if (cancelled.load() || Clock::now() >= deadline) return false;
      NSArray<NSPasteboardType>* types = item.types;
      if (!types.count || types.count > 128) return false;
      NSPasteboardItem* saved = [[NSPasteboardItem alloc] init];
      for (NSPasteboardType type in types) {
        const char* name = type.UTF8String;
        if (cancelled.load() || Clock::now() >= deadline || !name
            || !IsRestorableMacType(name)) return false;
        NSData* data = [item dataForType:type];
        if (!data || data.length > kMaximumSnapshotBytes - totalBytes) return false;
        totalBytes += data.length;
        if (![saved setData:[data copy] forType:type]) return false;
      }
      [snapshot addObject:saved];
    }
    if (board_.changeCount != before) return false;
    snapshot_ = [snapshot copy];
    snapshotCount_ = before;
    return true;
  }

  bool Begin() {
    if (board_.changeCount != snapshotCount_) return false;
    NSPasteboardItem* marker = [[NSPasteboardItem alloc] init];
    nonce_ = [@"yuejian-copy-" stringByAppendingString:[[NSUUID UUID] UUIDString]];
    if (![marker setString:nonce_ forType:NSPasteboardTypeString]
        || ![marker setString:nonce_ forType:kNonceType]) return false;
    // NSPasteboard has no atomic compare-and-write. Recheck immediately before
    // changing ownership and later restore only while the observed count is ours.
    if (board_.changeCount != snapshotCount_) return false;
    ownership_.Claim([board_ clearContents]);
    changed_ = true;
    const BOOL written = [board_ writeObjects:@[marker]];
    const NSInteger afterWrite = board_.changeCount;
    if ([[board_ stringForType:kNonceType] isEqualToString:nonce_]
        && board_.changeCount == afterWrite) ownership_.Claim(afterWrite);
    if (!written || !ownership_.MayRestore(afterWrite)) return false;
    markerCount_ = afterWrite;
    return true;
  }

  NSInteger markerCount() const { return markerCount_; }
  void ClaimCopy(NSInteger count) { ownership_.Claim(count); }
  bool IsMarker() const { return [[board_ stringForType:kNonceType] isEqualToString:nonce_]; }
  bool IsNonce(NSString* text) const { return [text isEqualToString:nonce_]; }

  void Restore(CaptureResult& result) {
    if (finished_) return;
    finished_ = true;
    if (!changed_) return;
    @try {
      if (!ownership_.MayRestore(board_.changeCount)) return;
      result.clipboardRestored = false;
      [board_ clearContents];
      if (snapshot_.count && ![board_ writeObjects:snapshot_]) {
        result.status = "error";
        result.message = "原剪贴板内容未能恢复，请检查剪贴板。";
        return;
      }
      result.clipboardRestored = true;
    } @catch (NSException* exception) {
      (void)exception;
      result.clipboardRestored = false;
      result.status = "error";
      result.message = "原剪贴板内容未能恢复，请检查剪贴板。";
    }
  }

 private:
  NSPasteboard* __strong board_;
  NSArray<NSPasteboardItem*>* __strong snapshot_ = nil;
  NSString* __strong nonce_ = nil;
  NSInteger snapshotCount_ = -1;
  NSInteger markerCount_ = -1;
  MacClipboardOwnership ownership_;
  bool changed_ = false;
  bool finished_ = false;
};

CaptureResult CaptureWithCopy(pid_t pid, CGWindowID identifier,
                              AXUIElementRef application, AXUIElementRef window,
                              std::atomic_bool& cancelled, Clock::time_point deadline) {
  if (!window) return Failure("unsupported", "当前应用没有提供可读取的选中文字。");
  const auto keyDeadline = std::min(deadline, Clock::now() + std::chrono::milliseconds(1500));
  while (!ModifiersReleased()) {
    if (cancelled.load()) return Failure("cancelled", "本次翻译已取消。");
    if (Clock::now() >= keyDeadline) return Failure("timeout", "请松开快捷键后重试。");
    if (!SameSource(pid, identifier, application, window)) return Failure("foreground-changed", "当前窗口已改变，请重新选择文字。");
    std::this_thread::sleep_for(std::chrono::milliseconds(15));
  }
  if (cancelled.load()) return Failure("cancelled", "本次翻译已取消。");
  if (!SameSource(pid, identifier, application, window)) return Failure("foreground-changed", "当前窗口已改变，请重新选择文字。");
  if (!CGPreflightPostEventAccess()) return Failure("permission", "请先允许阅间使用辅助功能。");

  NSPasteboard* board = [NSPasteboard generalPasteboard];
  ClipboardTransaction transaction(board);
  CaptureResult result;
  @try {
    result = [&]() -> CaptureResult {
      if (!transaction.Snapshot(cancelled, deadline)) {
        if (cancelled.load()) return Failure("cancelled", "本次翻译已取消。");
        return Failure("clipboard-unavailable", "当前剪贴板内容无法安全备份，请稍后重试。");
      }
      if (cancelled.load()) return Failure("cancelled", "本次翻译已取消。");
      if (Clock::now() >= deadline) return Failure("timeout", "读取选中文字超时，请重试。");
      if (!SameSource(pid, identifier, application, window)) return Failure("foreground-changed", "当前窗口已改变，请重新选择文字。");
      if (Clock::now() >= deadline) return Failure("timeout", "读取选中文字超时，请重试。");
      if (!transaction.Begin()) return Failure("clipboard-unavailable", "剪贴板正在被其他应用使用，请重试。");
      if (cancelled.load()) return Failure("cancelled", "本次翻译已取消。");
      if (!SameSource(pid, identifier, application, window)) return Failure("foreground-changed", "当前窗口已改变，请重新选择文字。");
      if (Clock::now() >= deadline) return Failure("timeout", "读取选中文字超时，请重试。");
      if (!PostCopy()) return Failure("permission", "无法读取选中文字，请检查辅助功能权限。");

      // Once events are posted, always grant the target its response interval;
      // an almost-expired outer deadline must not restore the marker before
      // the queued Cmd+C reaches the target application.
      const auto copyDeadline = Clock::now() + std::chrono::milliseconds(1800);
      while (Clock::now() < copyDeadline) {
        const NSInteger copiedCount = board.changeCount;
        if (copiedCount != transaction.markerCount()) {
          // A nonce left in place is not a successful copy. Do not consume data
          // from a previous clipboard owner or restore over another writer.
          if (transaction.IsMarker()) return Failure("clipboard-unavailable", "未取得本次选中文字，请重新选择后重试。");
          NSString* copied = [board stringForType:NSPasteboardTypeString];
          if (board.changeCount != copiedCount) return Failure("clipboard-unavailable", "剪贴板已改变，请重试。");
          if (!SameSource(pid, identifier, application, window)) return Failure("foreground-changed", "当前窗口已改变，请重新选择文字。");
          transaction.ClaimCopy(copiedCount);
          if (cancelled.load()) return Failure("cancelled", "本次翻译已取消。");
          if (!HasText(copied) || transaction.IsNonce(copied)) return Failure("empty", "请先选中要翻译的文字。");
          if (copied.length > kMaximumSelectionUnits) return Failure("too-long", "选文超过 8,000 字符，请缩小范围。");
          CaptureResult captured;
          captured.status = "ok";
          captured.method = "copy";
          captured.text = Text((__bridge CFStringRef)copied);
          return captured;
        }
        // Once Cmd+C was posted, drain its response even after cancellation so
        // restoration does not race the ordinary asynchronous copy action.
        std::this_thread::sleep_for(std::chrono::milliseconds(15));
      }
      if (cancelled.load()) return Failure("cancelled", "本次翻译已取消。");
      return Failure("empty", "未取得选中文字，请确认当前内容可以复制。");
    }();
  } @catch (NSException* exception) {
    (void)exception;
    result = Failure("clipboard-unavailable", "无法安全读取剪贴板，请重试。");
  } @finally {
    transaction.Restore(result);
  }
  return result;
}

}  // namespace

bool HasAccessibilityPermission() {
  return AXIsProcessTrusted();
}

bool RequestAccessibilityPermission() {
  __block bool trusted = false;
  void (^request)(void) = ^{
    trusted = AXIsProcessTrustedWithOptions((__bridge CFDictionaryRef)@{
      (__bridge NSString*)kAXTrustedCheckOptionPrompt: @YES,
    });
  };
  if ([NSThread isMainThread]) request();
  else dispatch_sync(dispatch_get_main_queue(), request);
  return trusted;
}

ForegroundContext SnapshotForegroundContext() {
  @autoreleasepool {
    ForegroundContext context;
    @try {
      const pid_t pid = FrontmostPid();
      if (pid <= 0 || pid == getpid()) {
        context.failureStatus = "empty";
        context.failureMessage = "请先在其他应用中选中文字。";
        return context;
      }
      const CGWindowID window = FrontmostWindow(pid);
      if (window == kCGNullWindowID) {
        context.failureStatus = "unsupported";
        context.failureMessage = "当前应用没有提供可识别的前台窗口。";
        return context;
      }
      if (FrontmostPid() != pid || FrontmostWindow(pid) != window) {
        context.failureStatus = "foreground-changed";
        context.failureMessage = "当前窗口已改变，请重新选择文字。";
        return context;
      }
      context.processId = static_cast<uintptr_t>(pid);
      context.windowId = static_cast<uintptr_t>(window);
    } @catch (NSException* exception) {
      (void)exception;
      context.failureStatus = "error";
      context.failureMessage = "无法识别当前窗口，请重试。";
    }
    return context;
  }
}

CaptureResult CaptureSelection(std::atomic_bool& cancelled, const ForegroundContext& foreground) {
  @autoreleasepool {
    @try {
      if (cancelled.load()) return Failure("cancelled", "本次翻译已取消。");
      if (!foreground.failureStatus.empty()) {
        return Failure(foreground.failureStatus.c_str(), foreground.failureMessage.c_str());
      }
      if (foreground.processId == 0
          || foreground.processId > static_cast<uintptr_t>(std::numeric_limits<pid_t>::max())
          || foreground.windowId == 0
          || foreground.windowId > std::numeric_limits<CGWindowID>::max()) {
        return Failure("unsupported", "无法识别当前窗口，请重试。");
      }
      const pid_t pid = static_cast<pid_t>(foreground.processId);
      const CGWindowID identifier = static_cast<CGWindowID>(foreground.windowId);
      if (!SameSource(pid, identifier, nullptr, nullptr)) {
        return Failure("foreground-changed", "当前窗口已改变，请重新选择文字。");
      }
      if (!HasAccessibilityPermission()) return Failure("permission", "请先允许阅间使用辅助功能。");
      const auto deadline = Clock::now() + std::chrono::seconds(6);
      ScopedCF<AXUIElementRef> application(AXUIElementCreateApplication(pid));
      if (!application.get()) return Failure("unsupported", "当前应用没有提供可读取的选中文字。");
      AXUIElementSetMessagingTimeout(application.get(), kAXCallTimeout);
      auto window = ElementAttribute(application.get(), kAXFocusedWindowAttribute);
      auto focused = ElementAttribute(application.get(), kAXFocusedUIElementAttribute);

      auto candidate = std::move(focused);
      for (int depth = 0; candidate.get() && depth < 6; ++depth) {
        if (cancelled.load()) return Failure("cancelled", "本次翻译已取消。");
        if (Clock::now() >= deadline) return Failure("timeout", "读取选中文字超时，请重试。");
        auto direct = ReadElement(candidate.get(), cancelled, deadline);
        if (direct.state == ReadState::protectedText) return Failure("unsupported", "此输入框不支持划词翻译。");
        if (direct.state == ReadState::oversized) return Failure("too-long", "选文超过 8,000 字符，请缩小范围。");
        if (direct.state == ReadState::selected) {
          if (!SameSource(pid, identifier, application.get(), window.get())) return Failure("foreground-changed", "当前窗口已改变，请重新选择文字。");
          if (cancelled.load()) return Failure("cancelled", "本次翻译已取消。");
          CaptureResult captured;
          captured.status = "ok";
          captured.method = "accessibility";
          captured.text = std::move(direct.text);
          return captured;
        }
        // A caret/partial result belongs to the focused control. Do not climb
        // into an ancestor and accidentally use an unrelated stale selection.
        if (direct.state != ReadState::unavailable) break;
        if (window.get() && CFEqual(window.get(), candidate.get())) break;
        auto parent = ElementAttribute(candidate.get(), kAXParentAttribute);
        if (!parent.get() || CFEqual(parent.get(), candidate.get())) break;
        candidate = std::move(parent);
      }
      return CaptureWithCopy(pid, identifier, application.get(), window.get(), cancelled, deadline);
    } @catch (NSException* exception) {
      (void)exception;
      return Failure("error", "无法读取选中文字，请重试。");
    }
  }
}

}  // namespace selection_native
