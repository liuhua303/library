#pragma once

#include <cstddef>
#include <string>
#include <string_view>

namespace selection_native {

// Materialized NSData can be round-tripped. A file/data promise represents a
// live provider instead, so copying its opaque bytes is not a safe backup.
inline bool IsRestorableMacType(std::string_view type) {
  if (type.empty()) return false;
  std::string lower(type);
  for (char& value : lower) {
    if (value >= 'A' && value <= 'Z') value = static_cast<char>(value + ('a' - 'A'));
  }
  return lower.find("promise") == std::string::npos;
}

enum class MacPasteboardAccess { implicitAllow, alwaysAllow, ask, deny };

// Privacy-denied reads can look empty. Only confirmed unconditional access
// permits an empty snapshot; nonempty snapshots still require every data type.
inline bool MaySnapshotMacClipboard(size_t itemCount, bool hasNonItemTypes,
                                    MacPasteboardAccess access) {
  if (access == MacPasteboardAccess::deny) return false;
  if (itemCount != 0) return true;
  if (hasNonItemTypes) return false;
  return access == MacPasteboardAccess::implicitAllow
      || access == MacPasteboardAccess::alwaysAllow;
}

struct MacClipboardOwnership {
  long long generation = -1;
  void Claim(long long value) { generation = value; }
  bool MayRestore(long long current) const {
    return generation >= 0 && current >= 0 && current == generation;
  }
};

}  // namespace selection_native
