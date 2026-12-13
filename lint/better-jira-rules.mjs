import { dirname, posix } from "node:path";

const isTestFile = (filename) => /\.(test|e2e|real)\.[cm]?[jt]sx?$/.test(filename);
const isSrcFile = (filename) => filename.includes("/src/") || filename.startsWith("src/");
const isClientFile = (filename) => filename.includes("/apps/web/src/") || filename.startsWith("apps/web/src/");
const isWriteTransportFile = (filename) => filename.endsWith("/packages/shared/src/write-transport.ts") || filename === "packages/shared/src/write-transport.ts";
const isLazyLoadableFile = (filename) => filename.endsWith("/apps/web/src/lib/lazy-loadable.ts") || filename === "apps/web/src/lib/lazy-loadable.ts";
const isBrowserStorageFile = (filename) => filename.endsWith("/apps/web/src/lib/browser-storage.ts") || filename === "apps/web/src/lib/browser-storage.ts";

function isStorageGetItem(node) {
  if (!node) return false;
  if (node.type === "CallExpression") {
    const callee = node.callee;
    if (callee?.type === "MemberExpression" && !callee.computed && callee.property?.type === "Identifier" && callee.property.name === "getItem") {
      const obj = callee.object;
      if (obj?.type === "Identifier" && (obj.name === "localStorage" || obj.name === "sessionStorage")) return true;
      if (
        obj?.type === "MemberExpression" &&
        !obj.computed &&
        obj.property?.type === "Identifier" &&
        (obj.property.name === "localStorage" || obj.property.name === "sessionStorage")
      ) {
        return true;
      }
    }
    return false;
  }
  if (node.type === "LogicalExpression") return isStorageGetItem(node.left) || isStorageGetItem(node.right);
  if (node.type === "ConditionalExpression") return isStorageGetItem(node.consequent) || isStorageGetItem(node.alternate);
  if (node.type === "ChainExpression" || node.type === "TSAsExpression" || node.type === "TSNonNullExpression" || node.type === "ParenthesizedExpression") {
    return isStorageGetItem(node.expression);
  }
  return false;
}

const HARDCODED_JIRA_TYPES = new Set(["Subtask", "Sub-task", "subtask", "sub-task", "Epic"]);
const TYPE_IDENTIFIERS = new Set(["type", "issueType", "issuetype", "parentType", "name"]);

function isTypeExpr(node) {
  if (!node) return false;
  if (node.type === "Identifier") return TYPE_IDENTIFIERS.has(node.name);
  if (node.type === "MemberExpression" && !node.computed && node.property?.type === "Identifier") {
    return TYPE_IDENTIFIERS.has(node.property.name);
  }
  if (node.type === "ChainExpression") return isTypeExpr(node.expression);
  return false;
}

function stringLiteralValue(node) {
  if (!node) return null;
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  if (node.type === "TemplateLiteral" && node.expressions.length === 0) {
    return node.quasis[0]?.value?.cooked ?? null;
  }
  return null;
}

function urlTextOf(node) {
  if (!node) return "";
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  if (node.type === "TemplateLiteral") {
    return node.quasis.map((q) => q.value.cooked ?? q.value.raw ?? "").join("${}");
  }
  return "";
}

function isPostMethod(initNode) {
  if (!initNode || initNode.type !== "ObjectExpression") return false;
  for (const prop of initNode.properties) {
    if (prop.type !== "Property") continue;
    const key = prop.key.type === "Identifier" ? prop.key.name : prop.key.value;
    if (key === "method") {
      const val = stringLiteralValue(prop.value);
      return val?.toUpperCase() === "POST";
    }
  }
  return false;
}

function importBoundary(layer, prohibited, message) {
  return {
    create(context) {
      const filename = context.filename.replaceAll("\\", "/");
      if (isTestFile(filename) || !layer.test(filename)) return {};

      function check(source) {
        const specifier = stringLiteralValue(source);
        if (!specifier) return;
        const target = specifier.startsWith("@lira/web/")
          ? `apps/web/src/${specifier.slice("@lira/web/".length)}`
          : specifier.startsWith("@lira/server/")
            ? `apps/server/src/${specifier.slice("@lira/server/".length)}`
            : specifier.startsWith(".")
              ? posix.join(dirname(filename), specifier)
              : "";
        if (prohibited.test(posix.normalize(target))) context.report({ node: source, message });
      }

      return {
        ImportDeclaration: (node) => check(node.source),
        ExportNamedDeclaration: (node) => check(node.source),
        ExportAllDeclaration: (node) => check(node.source),
        ImportExpression: (node) => check(node.source),
        TSImportType: (node) => check(node.source),
      };
    },
  };
}

export default {
  meta: { name: "better-jira" },
  rules: {
    "no-shared-app-import": importBoundary(
      /(^|\/)packages\/shared\/src\//,
      /(^|\/)apps\/(web|server)\/src(\/|$)/,
      "Shared code cannot depend on app entry layers. Move the shared contract to packages/shared/src or pass it into the shared function.",
    ),
    "no-component-app-import": importBoundary(
      /(^|\/)apps\/web\/src\/components\//,
      /(^|\/)apps\/web\/src\/(?!components\/|lib\/)/,
      "Client primitives cannot depend on application modules. Pass the dependency through a prop or compose it at the call site.",
    ),
    "no-hardcoded-jira-type-name": {
      create(context) {
        if (isTestFile(context.filename) || !isSrcFile(context.filename)) return {};
        return {
          BinaryExpression(node) {
            if (!["===", "!==", "==", "!="].includes(node.operator)) return;
            const leftStr = stringLiteralValue(node.left);
            const rightStr = stringLiteralValue(node.right);
            if (rightStr && HARDCODED_JIRA_TYPES.has(rightStr) && isTypeExpr(node.left)) {
              context.report({
                node,
                message: `Do not compare Jira issue types by string name ("${rightStr}"). Check Jira's subtask flag or hierarchyLevel (see packages/shared/src/issue-properties.ts and packages/shared/src/epics.ts).`,
              });
            } else if (leftStr && HARDCODED_JIRA_TYPES.has(leftStr) && isTypeExpr(node.right)) {
              context.report({
                node,
                message: `Do not compare Jira issue types by string name ("${leftStr}"). Check Jira's subtask flag or hierarchyLevel (see packages/shared/src/issue-properties.ts and packages/shared/src/epics.ts).`,
              });
            }
          },
        };
      },
    },
    "no-raw-popover-on-open-change": {
      create(context) {
        if (isTestFile(context.filename) || !isSrcFile(context.filename)) return {};
        return {
          JSXOpeningElement(node) {
            if (node.name?.type !== "JSXIdentifier" || node.name.name !== "AriaPopover") return;
            const hasIsNonModal = node.attributes.some(
              (attr) => attr.type === "JSXAttribute" && attr.name?.name === "isNonModal",
            );
            if (!hasIsNonModal) return;
            for (const attr of node.attributes) {
              if (attr.type !== "JSXAttribute" || attr.name?.name !== "onOpenChange") continue;
              const expr = attr.value?.type === "JSXExpressionContainer" ? attr.value.expression : null;
              if (expr && (expr.type === "ArrowFunctionExpression" || expr.type === "FunctionExpression")) {
                context.report({
                  node: attr,
                  message:
                    "Do not pass a raw inline onOpenChange handler to a releasing AriaPopover. Pass useRelease's onOpenChange(close) in apps/web/src/components/menu-surface.tsx so a menu row opening a dialog is not closed by React Aria's focus return.",
                });
              }
            }
          },
        };
      },
    },
    "no-raw-write-fetch": {
      create(context) {
        if (isTestFile(context.filename) || !isSrcFile(context.filename) || isWriteTransportFile(context.filename)) return {};
        return {
          CallExpression(node) {
            if (node.callee?.type !== "Identifier" || node.callee.name !== "fetch") return;
            const url = urlTextOf(node.arguments[0]);
            const init = node.arguments[1];
            const isOps = url.includes("/api/issues/") && url.endsWith("/ops");
            const isUpload = url.includes("/api/issues/") && url.endsWith("/attachments") && isPostMethod(init);
            const isInboxWrite = url === "/api/inbox" && isPostMethod(init);
            if (isOps || isUpload || isInboxWrite) {
              context.report({
                node,
                message:
                  "Do not call fetch() directly for Jira or inbox writes. Use sendWriteRequest() or fetchWriteEndpoint() from packages/shared/src/write-transport.ts so Unreachable and 503 NoAnswer responses are retried instead of rolled back as refused.",
              });
            }
          },
        };
      },
    },
    "no-raw-react-lazy": {
      create(context) {
        const filename = context.filename.replaceAll("\\", "/");
        if (isTestFile(filename) || !isClientFile(filename) || isLazyLoadableFile(filename)) return {};
        const lazyLocals = new Set();
        const reactNamespaces = new Set(["React"]);
        return {
          ImportDeclaration(node) {
            if (stringLiteralValue(node.source) !== "react") return;
            for (const spec of node.specifiers ?? []) {
              if (spec.type === "ImportSpecifier" && spec.imported?.name === "lazy" && spec.local?.name) {
                lazyLocals.add(spec.local.name);
              } else if ((spec.type === "ImportDefaultSpecifier" || spec.type === "ImportNamespaceSpecifier") && spec.local?.name) {
                reactNamespaces.add(spec.local.name);
              }
            }
          },
          CallExpression(node) {
            const callee = node.callee;
            const isDirectLazy = callee?.type === "Identifier" && lazyLocals.has(callee.name);
            const isMemberLazy =
              callee?.type === "MemberExpression" &&
              !callee.computed &&
              callee.object?.type === "Identifier" &&
              reactNamespaces.has(callee.object.name) &&
              callee.property?.type === "Identifier" &&
              callee.property.name === "lazy";
            if (isDirectLazy || isMemberLazy) {
              context.report({
                node,
                message:
                  "Do not call React.lazy() directly in client code; an offline fetch failure permanently poisons it. Use lazyLoadable() from apps/web/src/lib/lazy-loadable.ts (or useSyncExternalStore for non-Suspense node views like apps/web/src/features/media/media-loader.tsx).",
              });
            }
          },
        };
      },
    },
    "no-raw-json-parse-storage": {
      create(context) {
        const filename = context.filename.replaceAll("\\", "/");
        if (isTestFile(filename) || !isClientFile(filename) || isBrowserStorageFile(filename)) return {};
        return {
          CallExpression(node) {
            const callee = node.callee;
            if (
              callee?.type !== "MemberExpression" ||
              callee.computed ||
              callee.object?.type !== "Identifier" ||
              callee.object.name !== "JSON" ||
              callee.property?.type !== "Identifier" ||
              callee.property.name !== "parse"
            ) {
              return;
            }
            if (isStorageGetItem(node.arguments[0])) {
              context.report({
                node,
                message:
                  "Do not parse browser storage inline with JSON.parse(localStorage/sessionStorage.getItem(...)). Use readStored(), readSessionStored(), or decodeStored() from apps/web/src/lib/browser-storage.ts so corrupt entries fail per key without aborting callers.",
              });
            }
          },
        };
      },
    },
    "no-prod-as-any": {
      create(context) {
        if (isTestFile(context.filename)) return {};
        if (!context.filename.includes("/src/") && !context.filename.startsWith("src/")) return {};
        return {
          TSAsExpression(node) {
            if (node.typeAnnotation?.type === "TSAnyKeyword") {
              context.report({
                node,
                message:
                  "Do not use 'as any' in production code. Use typed field helpers (getIssueField/copyIssueField/pickIssueFields in packages/shared/src/issue-model.ts) or define a typed boundary interface.",
              });
            }
          },
        };
      },
    },
    "no-undefined-bg-token": {
      create(context) {
        if (isTestFile(context.filename) || !isClientFile(context.filename)) return {};
        const checkClass = (node, text) => {
          if (typeof text === "string" && /(?:^|\s)bg-bg(?:\s|$|\/)/.test(text)) {
            context.report({
              node,
              message:
                "Tailwind token 'bg-bg' is not defined in apps/web/src/index.css and renders transparent. Use a defined Linear surface token (bg-app, bg-panel, bg-col, or bg-card).",
            });
          }
        };
        return {
          Literal(node) {
            if (typeof node.value === "string") checkClass(node, node.value);
          },
          TemplateElement(node) {
            checkClass(node, node.value?.cooked ?? node.value?.raw);
          },
        };
      },
    },
    "no-focus-sync-patch": {
      create(context) {
        const filename = context.filename.replaceAll("\\", "/");
        if (isTestFile(filename) || !/(^|\/)apps\/web\/src\/routes\//.test(filename)) return {};
        return {
          CallExpression(node) {
            const callee = node.callee;
            if (
              callee?.type === "MemberExpression" &&
              !callee.computed &&
              callee.property?.type === "Identifier" &&
              callee.property.name === "addEventListener" &&
              callee.object?.type === "Identifier" &&
              (callee.object.name === "document" || callee.object.name === "window")
            ) {
              const evt = stringLiteralValue(node.arguments?.[0]);
              if (evt === "focusin" || evt === "pointerdown") {
                context.report({
                  node,
                  message:
                    "Do not add ad-hoc document/window focusin or pointerdown sync patches in route views. Route focus and empty-space clearing through apps/web/src/lib/focus-store.ts and apps/web/src/components/focus-dom.ts.",
                });
              }
            }
          },
        };
      },
    },
  },
};
