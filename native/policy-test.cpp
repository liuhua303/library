#include "clipboard-policy.h"
#include "mac-policy.h"

#include <cstdlib>
#include <iostream>

namespace {
void Check(bool condition, const char* label) {
  if (!condition) {
    std::cerr << "FAIL: " << label << '\n';
    std::exit(1);
  }
}
}  // namespace

int main() {
  using namespace selection_native;
  ClipboardOwnership ownership;
  Check(!ownership.MayRestore(11), "untouched clipboard cannot be restored");
  ownership.Claim(11);
  Check(ownership.MayRestore(11), "cancel/timeout can restore owned marker");
  Check(!ownership.MayRestore(12), "concurrent user copy must be preserved");
  ownership.Claim(15);
  Check(ownership.MayRestore(15) && !ownership.MayRestore(11), "fresh target copy replaces marker generation");
  Check(!ownership.MayRestore(0), "unknown generation never permits restoration");
  Check(IsRestorableWindowsFormat(13, L""), "unicode text snapshot supported");
  Check(IsRestorableWindowsFormat(0xc001, L"HTML Format"), "HTML snapshot supported");
  Check(!IsRestorableWindowsFormat(2, L""), "GDI handles reject before mutation");
  Check(!IsRestorableWindowsFormat(0xc001, L"Ole Private Data"), "live OLE clipboard rejects before mutation");
  Check(!IsRestorableWindowsFormat(0xc001, L"unrecognised custom format"), "unknown format rejects before mutation");
  const std::vector<uint8_t> japanese = {0x41, 0, 0xe5, 0x65, 0x2c, 0x67, 0x3d, 0xd8, 0x00, 0xde, 0, 0};
  const auto decoded = DecodeClipboardUnicode(japanese);
  Check(decoded && *decoded == u"A日本😀", "Japanese and non-BMP UTF16 stays exact");
  Check(!DecodeClipboardUnicode({0x41, 0}), "unterminated clipboard text rejects");
  Check(!DecodeClipboardUnicode({0x41, 0, 0}), "odd byte payload rejects");
  Check(DecodeClipboardUnicode({0x41, 0, 0, 0, 0xff, 0xff}) == std::optional<std::u16string>(u"A"), "allocated padding after terminator is not selected text");
  Check(!HasVisibleText(u" \t\r\n\u3000"), "blank selection rejects");
  Check(HasVisibleText(u"日本語"), "Japanese selection accepted");
  Check(IsRestorableMacType("public.utf8-plain-text"), "mac plain text materializes");
  Check(!IsRestorableMacType("com.apple.pasteboard.promised-file-url"), "mac UTI file promise rejects");
  Check(!IsRestorableMacType("NSFilesPromisePboardType"), "mac legacy promise rejects");
  Check(!IsRestorableMacType(""), "mac empty type rejects");
  Check(MaySnapshotMacClipboard(0, false, MacPasteboardAccess::implicitAllow), "legacy mac genuine empty snapshot");
  Check(MaySnapshotMacClipboard(0, false, MacPasteboardAccess::alwaysAllow), "mac authorized empty snapshot");
  Check(!MaySnapshotMacClipboard(0, false, MacPasteboardAccess::ask), "privacy-hidden mac data is not empty");
  Check(!MaySnapshotMacClipboard(1, false, MacPasteboardAccess::deny), "mac denied snapshot rejects");
  Check(MaySnapshotMacClipboard(1, true, MacPasteboardAccess::ask), "mac materialized items remain eligible");
  Check(!MaySnapshotMacClipboard(0, true, MacPasteboardAccess::alwaysAllow), "mac inconsistent empty inventory rejects");
  MacClipboardOwnership macOwnership;
  Check(!macOwnership.MayRestore(1), "mac untouched clipboard cannot restore");
  macOwnership.Claim(4294967300LL);
  Check(macOwnership.MayRestore(4294967300LL), "mac ownership retains 64bit count");
  Check(!macOwnership.MayRestore(4), "mac count never truncates to 32bit");
  std::cout << "selection policy: 29 checks passed (memory fixtures; no system clipboard access)\n";
  return 0;
}
