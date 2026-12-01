{
  "targets": [
    {
      "target_name": "selection",
      "sources": ["addon.cpp"],
      "defines": ["NAPI_VERSION=8"],
      "conditions": [
        ["OS=='win'", {
          "sources": ["windows.cpp"],
          "defines": ["UNICODE", "_UNICODE", "NOMINMAX", "WIN32_LEAN_AND_MEAN"],
          "libraries": ["uiautomationcore.lib", "ole32.lib", "oleaut32.lib", "user32.lib", "advapi32.lib", "bcrypt.lib"],
          "msvs_settings": {
            "VCCLCompilerTool": {"AdditionalOptions": ["/std:c++17", "/utf-8", "/EHsc"], "ExceptionHandling": 1, "RuntimeLibrary": 0}
          }
        }],
        ["OS=='mac'", {
          "sources": ["mac.mm"],
          "libraries": ["-framework AppKit", "-framework ApplicationServices", "-framework CoreGraphics"],
          "xcode_settings": {
            "CLANG_CXX_LANGUAGE_STANDARD": "c++17",
            "CLANG_CXX_LIBRARY": "libc++",
            "CLANG_ENABLE_OBJC_ARC": "YES",
            "GCC_ENABLE_CPP_EXCEPTIONS": "YES",
            "GCC_ENABLE_OBJC_EXCEPTIONS": "YES",
            "MACOSX_DEPLOYMENT_TARGET": "13.0"
          }
        }]
      ]
    },
    {
      "target_name": "selection_fixture",
      "sources": ["addon.cpp", "fixture-platform.cpp"],
      "defines": ["NAPI_VERSION=8"],
      "conditions": [
        ["OS=='win'", {"msvs_settings": {"VCCLCompilerTool": {"AdditionalOptions": ["/std:c++17", "/utf-8", "/EHsc"], "ExceptionHandling": 1, "RuntimeLibrary": 0}}}],
        ["OS=='mac'", {"xcode_settings": {"CLANG_CXX_LANGUAGE_STANDARD": "c++17", "GCC_ENABLE_CPP_EXCEPTIONS": "YES", "MACOSX_DEPLOYMENT_TARGET": "13.0"}}]
      ]
    },
    {
      "target_name": "selection_policy_test",
      "type": "executable",
      "sources": ["policy-test.cpp"],
      "conditions": [
        ["OS=='win'", {"msvs_settings": {"VCCLCompilerTool": {"AdditionalOptions": ["/std:c++17", "/utf-8", "/EHsc"], "ExceptionHandling": 1, "RuntimeLibrary": 0}}}],
        ["OS=='mac'", {"xcode_settings": {"CLANG_CXX_LANGUAGE_STANDARD": "c++17", "MACOSX_DEPLOYMENT_TARGET": "13.0"}}]
      ]
    }
  ]
}
