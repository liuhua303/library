#pragma once

#include <cstdint>
#include <optional>
#include <string>
#include <vector>

namespace selection_native {

constexpr size_t kClipboardByteLimit = 32 * 1024 * 1024;
constexpr size_t kSelectionCharacterLimit = 256 * 1024;

// Only claim generations written by this transaction or verified as a fresh
// copy from the captured target. Another application's copy is never ours.
struct ClipboardOwnership {
  std::optional<uint32_t> generation;
  bool MayRestore(uint32_t current) const {
    return generation.has_value() && current != 0 && current == *generation;
  }
  void Claim(uint32_t current) { generation = current; }
};

inline bool HasVisibleText(const std::u16string& text) {
  for (char16_t c : text) {
    if (c != u' ' && c != u'\t' && c != u'\r' && c != u'\n' && c != u'\v' &&
        c != u'\f' && c != u'\u00a0' && c != u'\u3000' && c != 0) return true;
  }
  return false;
}

// These formats have an independently restorable HGLOBAL representation. OLE
// object handles, owner-display, private/GDI formats and unrecognised registered
// formats are deliberately rejected before EmptyClipboard is ever called.
inline bool IsRestorableWindowsFormat(uint32_t format, const std::wstring& name) {
  switch (format) {
    case 1: case 7: case 8: case 13: case 15: case 16: case 17: return true;
    default: break;
  }
  if (format < 0xc000) return false;
  static const wchar_t* names[] = {
    L"HTML Format", L"Rich Text Format", L"Rich Text Format Without Objects",
    L"PNG", L"image/png", L"image/jpeg", L"image/gif", L"image/bmp",
    L"text/plain", L"text/html", L"text/rtf", L"UTF8_STRING",
    L"Preferred DropEffect", L"Performed DropEffect", L"Logical Performed DropEffect"
  };
  for (const wchar_t* supported : names) if (name == supported) return true;
  return false;
}

inline std::optional<std::u16string> DecodeClipboardUnicode(
    const std::vector<uint8_t>& data) {
  if (data.size() < 2 || data.size() % 2 != 0) return std::nullopt;
  std::u16string text;
  for (size_t i = 0; i < data.size(); i += 2) {
    const char16_t c = static_cast<char16_t>(data[i] | (uint16_t(data[i + 1]) << 8));
    if (c == 0) return text;
    if (text.size() >= kSelectionCharacterLimit) return std::nullopt;
    text.push_back(c);
  }
  return std::nullopt;
}

}  // namespace selection_native
