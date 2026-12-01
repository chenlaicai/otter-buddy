import js from "@eslint/js";
import tseslint from "typescript-eslint";
import reactHooks from "eslint-plugin-react-hooks";

/**
 * Clean Architecture layer dependency rules 
 *
 * Dependency direction (outer -> inner):
 *   frameworks/ -> interface-adapters/ -> usecases/ -> entities/
 *
 * Rules:
 * - entities/: no imports from usecases, interface-adapters, or frameworks (except @frameworks/logger per)
 * - usecases/: no imports from interface-adapters or frameworks (except @frameworks/logger per)
 * - interface-adapters/: no imports from frameworks
 * - frameworks/: no restrictions (may import from all inner layers)
 * - main.ts: Composition Root, exempt from all layer restrictions
 *
 * Cross-cutting exemption : @frameworks/logger is allowed in entities/ and usecases/.
 * Config: @frameworks/config is NOT exempt — must be injected via main.ts.
 */

/**
 * Frameworks restricted from inner layers: default-deny（deny-all-except-logger）.
 * 原白名单式列举已失守（metrics/scheduler/feishu 遗漏未被拦截，
 * scheduler-service 曾直接值导入 @frameworks/metrics）。取反为默认全限制，
 * 新增 frameworks 模块自动被覆盖，无需维护清单。豁免仅 logger。
 */
const restrictedFrameworks = [{
  // deny-all-except-logger-and-repo-root：ESLint 10 的 patterns 对象不支持 allow 例外字段，
  // 用负向前瞻实现"除 logger / repo-root 外全限制"（豁免 logger；repo-root 豁免见
  // /——纯路径常量模块零依赖，usecases 运行时资源定位（prompt 模板/
  // seed 数据）需在不破坏依赖方向的前提下使用，与 logger 豁免同性质）。
  // stock 豁免随 @frameworks/stock 目录整体移除而移除
  regex: "(?:^|@|/)frameworks/(?!logger(?:/|$)|repo-root(?:/|$))",
  message: "Inner layers cannot import from frameworks (except @frameworks/logger and @frameworks/repo-root per D39/#429)",
}];

export default tseslint.config(
  {
    ignores: ["dist/**", "packages/*/dist/**", "packages/*/release/**", "node_modules/**", ".claude/**", ".otter/**", ".snail/**", ".git/**", "logs/**", "docs/**", "web/dist/**", "web/node_modules/**", "extensions/**", ".venv*/**", "data/**", "game/**"],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    // Node CLI scripts: need node globals (process, console, __dirname)
    files: ["scripts/**/*.mjs", "scripts/**/*.cjs", "deploy/**/*.mjs", "deploy/**/*.cjs"],
    languageOptions: {
      globals: {
        process: "readonly",
        console: "readonly",
        __dirname: "readonly",
        __filename: "readonly",
        fetch: "readonly",
      },
    },
    rules: {
      "no-console": "off",
    },
  },
  {
    // 牌局页（web-mahjong/，模块四）：浏览器环境原生 ES 模块
    files: ["web-mahjong/**/*.js"],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: "module",
      globals: {
        window: "readonly",
        document: "readonly",
        location: "readonly",
        history: "readonly",
        navigator: "readonly",
        sessionStorage: "readonly",
        localStorage: "readonly",
        fetch: "readonly",
        console: "readonly",
        EventSource: "readonly",
        URL: "readonly",
        TextEncoder: "readonly",
        setTimeout: "readonly",
        clearTimeout: "readonly",
        setInterval: "readonly",
        clearInterval: "readonly",
        globalThis: "readonly",
        HTMLElement: "readonly",
      },
    },
    rules: {
      "no-console": "off",
    },
  },
  {
    files: ["web/src/**/*.{ts,tsx}"],
    plugins: { "react-hooks": reactHooks },
    rules: {
      "no-console": "off",
      "react-hooks/rules-of-hooks": "error",
      "react-hooks/exhaustive-deps": "warn",
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
    },
  },
  {
    // Vendored Liquid Glass upstream: keep engine and DOM sampler byte-identical;
    // integration-only changes belong in TopBar or the documented option selector.
    files: ["web/src/components/liquid-glass/**/*.{ts,tsx}"],
    rules: {
      "prefer-const": "off",
    },
  },
  {
    files: ["src/**/*.ts"],
    rules: {
      "complexity": ["error", 12],
      "max-depth": ["error", 4],
      "max-lines": ["error", { max: 450, skipBlankLines: true, skipComments: true }],
      "max-lines-per-function": ["error", { max: 60, skipBlankLines: true, skipComments: true }],
      "max-params": ["error", 5],
      "max-statements": ["error", 25],
      "no-console": "warn",
      "@typescript-eslint/consistent-type-imports": "error",
      "@typescript-eslint/explicit-function-return-type": "off",
      "@typescript-eslint/explicit-module-boundary-types": "off",
      "@typescript-eslint/no-explicit-any": "off",
      "@typescript-eslint/no-require-imports": "off",
      "@typescript-eslint/no-unused-vars": [
        "error",
        {
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
          caughtErrorsIgnorePattern: "^_"
        }
      ]
    }
  },
  // Layer 1: entities/ — cannot import from any outer layer (except @frameworks/logger per)
  {
    files: ["src/entities/**/*.ts"],
    rules: {
      "no-restricted-imports": ["error", {
        patterns: [
          {
            group: ["@usecases/**", "@interface-adapters/**", "**/usecases/**", "**/interface-adapters/**"],
            message: "Entities layer cannot import from usecases or interface-adapters"
          },
          ...restrictedFrameworks
        ]
      }]
    }
  },
  // Layer 2: usecases/ — cannot import from interface-adapters or frameworks (except @frameworks/logger per)
  {
    files: ["src/usecases/**/*.ts"],
    rules: {
      "no-restricted-imports": ["error", {
        patterns: [
          {
            group: ["@interface-adapters/**", "**/interface-adapters/**"],
            message: "Use cases layer cannot import from interface-adapters"
          },
          ...restrictedFrameworks
        ]
      }]
    }
  },
  // Layer 3: interface-adapters/ — cannot import from frameworks at all
  // 豁免：@frameworks/repo-root（纯路径探测，零业务依赖）。
  // stock/python 豁免随 @frameworks/stock 目录整体移除而移除
  {
    files: ["src/interface-adapters/**/*.ts"],
    rules: {
      "no-restricted-imports": ["error", {
        patterns: [
          {
            group: ["(?:^|@|/)frameworks/(?!logger(?:/|$)|repo-root(?:/|$))"],
            message: "Interface adapters layer cannot import from frameworks (except @frameworks/logger and @frameworks/repo-root per #429)"
          }
        ]
      }]
    }
  },
  // Composition Root: main.ts exempt from layer restrictions
  {
    files: ["src/main.ts"],
    rules: {
      "no-restricted-imports": "off"
    }
  },
  // Test rules
  {
    files: ["tests/**/*.ts"],
    rules: {
      "complexity": ["error", 20],
      "max-lines-per-function": ["error", { max: 220, skipBlankLines: true, skipComments: true }],
      "max-statements": ["error", 140],
      "@typescript-eslint/no-explicit-any": "off",
      "no-restricted-syntax": ["error",
        { selector: "CallExpression[callee.property.name='toHaveBeenCalledWith']", message: "禁止断言调用参数--绑定实现细节。使用返回值/状态/副作用断言替代。" },
        { selector: "CallExpression[callee.property.name='toBeCalledTimes']", message: "禁止断言调用次数--绑定实现细节。使用返回值/状态/副作用断言替代。" },
        { selector: "CallExpression[callee.property.name='toHaveBeenCalledTimes']", message: "禁止断言调用次数--绑定实现细节。使用返回值/状态/副作用断言替代。" }
      ]
    }
  },
  // API integration tests: verifying parameter forwarding is the core value
  {
    files: ["tests/api/**/*.ts"],
    rules: {
      "no-restricted-syntax": "off",
      "max-lines-per-function": ["error", { max: 300, skipBlankLines: true, skipComments: true }],
    }
  }
);
