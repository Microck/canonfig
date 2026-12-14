/**
 * Mechanical UI design rules converted from ui/DESIGN.md and ui/docs/design/*.md.
 * Uses the plain ESLint-compatible plugin interface supported by oxlint without
 * extra runtime dependencies in ui/node_modules.
 */

const THIRD_PARTY_ICON_PACKAGES = [
  /^lucide-react(?:\/|$)/u,
  /^@heroicons\//u,
  /^react-icons(?:\/|$)/u,
  /^@radix-ui\/react-icons(?:\/|$)/u,
  /^@tabler\/icons-react(?:\/|$)/u,
  /^phosphor-react(?:\/|$)/u,
  /^@phosphor-icons\//u,
  /^@fortawesome\//u,
];

const LAYOUT_MOTION_PROPS = new Set(["width", "top", "left", "margin", "padding"]);
const MOTION_JSX_ATTRS = new Set(["animate", "initial", "exit"]);
const DITHER_VAR_ALLOWLIST = [
  /\/src\/lib\/dither\//u,
  /\/src\/shared\/shared\.tsx$/u,
  /\/src\/shared\/machine-map\/model\.ts$/u,
  /\/src\/workspace\/guide\.tsx$/u,
];
const SNAP_ALLOWLIST = [
  /\/src\/lib\/motion-token\.ts$/u,
  /\/src\/lib\/utils\.ts$/u,
];

function normalizedPath(context) {
  return String(context.filename ?? context.getFilename?.() ?? "").replace(/\\/gu, "/");
}

function isTestFile(context) {
  return /\.test\.[tj]sx?$/u.test(normalizedPath(context));
}

function isToastCall(node) {
  if (node.type !== "CallExpression") return false;
  const callee = node.callee;
  if (callee.type === "Identifier" && callee.name === "toast") return true;
  if (
    callee.type === "MemberExpression"
    && !callee.computed
    && callee.object.type === "Identifier"
    && callee.object.name === "toast"
  ) {
    return true;
  }
  return false;
}

function propertyKeyName(prop) {
  if (prop.type !== "Property" || prop.computed) return null;
  if (prop.key.type === "Identifier") return prop.key.name;
  if (prop.key.type === "Literal" && typeof prop.key.value === "string") return prop.key.value;
  return null;
}

function staticStringValue(node) {
  if (!node) return null;
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  if (node.type === "TemplateLiteral") {
    return node.quasis.map((q) => q.value.raw).join("");
  }
  return null;
}

function isNumericArraySnap(node) {
  if (node.type !== "ArrayExpression" || node.elements.length !== 4) return false;
  const nums = node.elements.map((el) => (el && el.type === "Literal" && typeof el.value === "number" ? el.value : null));
  return nums[0] === 0.175 && nums[1] === 0.885 && nums[2] === 0.32 && nums[3] === 1.1;
}

const canonfigUiPlugin = {
  meta: { name: "canonfig-ui" },
  rules: {
    "no-toast-position": {
      meta: {
        type: "problem",
        docs: { description: "Toasts are positioned once in App.tsx; never pass position to a toast call." },
        messages: {
          toastPosition: "Remove 'position' from toast options; toast placement is fixed globally in App.tsx.",
        },
      },
      create(context) {
        return {
          CallExpression(node) {
            if (!isToastCall(node)) return;
            for (const arg of node.arguments) {
              if (arg.type !== "ObjectExpression") continue;
              for (const prop of arg.properties) {
                if (propertyKeyName(prop) === "position") {
                  context.report({ node: prop, messageId: "toastPosition" });
                }
              }
            }
          },
        };
      },
    },

    "no-toast-exclamation": {
      meta: {
        type: "problem",
        docs: { description: "Disallow exclamation marks in toast titles and descriptions." },
        messages: {
          exclamation: "Remove exclamation marks from toast copy.",
        },
      },
      create(context) {
        return {
          CallExpression(node) {
            if (!isToastCall(node)) return;
            const titleText = staticStringValue(node.arguments[0]);
            if (titleText !== null && titleText.includes("!")) {
              context.report({ node: node.arguments[0], messageId: "exclamation" });
            }
            const options = node.arguments[1];
            if (options && options.type === "ObjectExpression") {
              for (const prop of options.properties) {
                if (propertyKeyName(prop) === "description") {
                  const desc = staticStringValue(prop.value);
                  if (desc !== null && desc.includes("!")) {
                    context.report({ node: prop.value, messageId: "exclamation" });
                  }
                }
              }
            }
          },
        };
      },
    },

    "no-em-dash": {
      meta: {
        type: "problem",
        docs: { description: "Disallow em dashes (U+2014) in UI copy, strings, and comments." },
        messages: {
          emDash: "Replace the em dash with a colon, comma, hyphen, or two sentences.",
        },
      },
      create(context) {
        return {
          Program(node) {
            const comments = context.sourceCode?.getAllComments?.() ?? [];
            for (const comment of comments) {
              if (comment.value.includes("\u2014")) {
                context.report({ loc: comment.loc, messageId: "emDash" });
              }
            }
            void node;
          },
          Literal(node) {
            if (typeof node.value === "string" && node.value.includes("\u2014")) {
              context.report({ node, messageId: "emDash" });
            }
          },
          TemplateElement(node) {
            if (node.value.raw.includes("\u2014")) {
              context.report({ node, messageId: "emDash" });
            }
          },
          JSXText(node) {
            if (node.value.includes("\u2014")) {
              context.report({ node, messageId: "emDash" });
            }
          },
        };
      },
    },

    "no-third-party-icons": {
      meta: {
        type: "problem",
        docs: { description: "Icons must come from @/components/icons (Solar icon set)." },
        messages: {
          thirdPartyIcon: "Import Solar icons from '@/components/icons' instead of '{{source}}'.",
        },
      },
      create(context) {
        return {
          ImportDeclaration(node) {
            const source = node.source.value;
            if (typeof source !== "string") return;
            if (THIRD_PARTY_ICON_PACKAGES.some((pattern) => pattern.test(source))) {
              context.report({ node, messageId: "thirdPartyIcon", data: { source } });
            }
          },
        };
      },
    },

    "no-raw-snap-easing": {
      meta: {
        type: "problem",
        docs: { description: "Import SNAP or SNAP_EASING from @/lib/utils instead of retyping the bezier curve." },
        messages: {
          rawSnap: "Import SNAP or SNAP_EASING from '@/lib/utils' instead of retyping 0.175, 0.885, 0.32, 1.1.",
        },
      },
      create(context) {
        const file = normalizedPath(context);
        if (SNAP_ALLOWLIST.some((pattern) => pattern.test(file))) return {};
        return {
          ArrayExpression(node) {
            if (isNumericArraySnap(node)) {
              context.report({ node, messageId: "rawSnap" });
            }
          },
          Literal(node) {
            if (typeof node.value === "string" && /0\.175\s*,\s*0\.885\s*,\s*0\.32\s*,\s*1\.1/u.test(node.value)) {
              context.report({ node, messageId: "rawSnap" });
            }
          },
          TemplateElement(node) {
            if (/0\.175\s*,\s*0\.885\s*,\s*0\.32\s*,\s*1\.1/u.test(node.value.raw)) {
              context.report({ node, messageId: "rawSnap" });
            }
          },
        };
      },
    },

    "no-non-composited-motion-prop": {
      meta: {
        type: "problem",
        docs: { description: "Do not animate layout properties (width, top, left, margin, padding) in motion props." },
        messages: {
          layoutMotion: "Do not animate layout property '{{prop}}'; animate transform or opacity instead.",
        },
      },
      create(context) {
        return {
          JSXAttribute(node) {
            if (node.name.type !== "JSXIdentifier" || !MOTION_JSX_ATTRS.has(node.name.name)) return;
            const expr = node.value?.type === "JSXExpressionContainer" ? node.value.expression : null;
            if (!expr || expr.type !== "ObjectExpression") return;
            for (const prop of expr.properties) {
              const key = propertyKeyName(prop);
              if (key !== null && LAYOUT_MOTION_PROPS.has(key)) {
                context.report({ node: prop, messageId: "layoutMotion", data: { prop: key } });
              }
            }
          },
        };
      },
    },

    "no-ascii-ellipsis-in-copy": {
      meta: {
        type: "problem",
        docs: { description: "Use the single ellipsis character (U+2026) instead of three dots in UI copy." },
        messages: {
          asciiEllipsis: "Use the ellipsis character '\u2026' instead of '...' in UI copy.",
        },
      },
      create(context) {
        if (isTestFile(context)) return {};
        const checkCopy = (node, text) => {
          if (typeof text !== "string" || !text.includes("...")) return;
          // Ignore paths, URLs, CLI command templates, and code tokens containing '...'.
          if (/(?:\/|https?:|canonfig\s|\.\.\.\s*$|^\s*\.\.\.$|json|toml|yaml)/u.test(text) && !/[A-Za-z]\.\.\./u.test(text)) return;
          if (/[A-Za-z0-9]\.{3}(?:$|\s|[)"'])/u.test(text)) {
            context.report({ node, messageId: "asciiEllipsis" });
          }
        };
        const COPY_JSX_ATTRS = new Set(["placeholder", "title", "label", "aria-label", "description", "subtitle", "empty", "busyLabel", "confirmLabel"]);
        const checkExpr = (expr) => {
          if (!expr) return;
          const str = staticStringValue(expr);
          if (str !== null) {
            checkCopy(expr, str);
            return;
          }
          if (expr.type === "ConditionalExpression") {
            checkExpr(expr.consequent);
            checkExpr(expr.alternate);
          } else if (expr.type === "LogicalExpression") {
            checkExpr(expr.right);
          }
        };
        return {
          JSXText(node) {
            checkCopy(node, node.value);
          },
          JSXExpressionContainer(node) {
            if (node.parent?.type === "JSXElement" || node.parent?.type === "JSXFragment") {
              checkExpr(node.expression);
            }
          },
          JSXAttribute(node) {
            const attrName = node.name?.type === "JSXIdentifier" ? node.name.name : null;
            if (attrName === null || !COPY_JSX_ATTRS.has(attrName) || !node.value) return;
            if (node.value.type === "Literal") {
              checkCopy(node.value, node.value.value);
            } else if (node.value.type === "JSXExpressionContainer") {
              checkExpr(node.value.expression);
            }
          },
          CallExpression(node) {
            if (!isToastCall(node)) return;
            const title = staticStringValue(node.arguments[0]);
            if (title !== null) checkCopy(node.arguments[0], title);
          },
        };
      },
    },

    "no-chained-type-assertions": {
      meta: {
        type: "problem",
        docs: { description: "Disallow chained double type assertions (as unknown as T / as any as T) that bypass real types." },
        messages: {
          chainedCast: "Avoid chained type assertions ('as unknown as ...' / 'as any as ...'); use real providers or typed fixtures instead.",
        },
      },
      create(context) {
        return {
          TSAsExpression(node) {
            if (node.expression?.type !== "TSAsExpression") return;
            const innerType = node.expression.typeAnnotation?.type;
            if (innerType !== "TSUnknownKeyword" && innerType !== "TSAnyKeyword") return;
            // Allow the HappyDOM window global augmentation shim in DOM test setup.
            const outerRef = node.typeAnnotation?.type === "TSTypeReference" && node.typeAnnotation.typeName?.type === "Identifier"
              ? node.typeAnnotation.typeName.name
              : null;
            if (outerRef === "HappyDOMWindow") return;
            context.report({ node, messageId: "chainedCast" });
          },
        };
      },
    },

    "no-dither-css-var-escape": {
      meta: {
        type: "problem",
        docs: { description: "Restrict var(--dither-color-*) usage to dither primitives and approved shared surfaces." },
        messages: {
          ditherVar: "Use semantic colour tokens or shared dither primitives instead of raw var(--dither-color-*).",
        },
      },
      create(context) {
        const file = normalizedPath(context);
        if (DITHER_VAR_ALLOWLIST.some((pattern) => pattern.test(file))) return {};
        return {
          Literal(node) {
            if (typeof node.value === "string" && node.value.includes("var(--dither-color-")) {
              context.report({ node, messageId: "ditherVar" });
            }
          },
          TemplateElement(node) {
            if (node.value.raw.includes("var(--dither-color-")) {
              context.report({ node, messageId: "ditherVar" });
            }
          },
        };
      },
    },
  },
};

export default canonfigUiPlugin;
