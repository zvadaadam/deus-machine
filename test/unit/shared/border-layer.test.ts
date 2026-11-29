import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";

const globalCssPath = path.resolve(__dirname, "../../../apps/web/src/global.css");

function splitBaseLayer(css: string) {
  const withoutComments = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const inBase: string[] = [];
  let outside = "";
  let i = 0;

  while (i < withoutComments.length) {
    const match = withoutComments.slice(i).match(/^@layer\s+base\s*\{/);
    if (!match) {
      outside += withoutComments[i];
      i += 1;
      continue;
    }
    const bodyStart = i + match[0].length;
    let depth = 1;
    let j = bodyStart;
    while (j < withoutComments.length && depth > 0) {
      if (withoutComments[j] === "{") depth += 1;
      else if (withoutComments[j] === "}") depth -= 1;
      j += 1;
    }
    inBase.push(withoutComments.slice(bodyStart, j - 1));
    i = j;
  }

  return { inBase: inBase.join("\n"), outside };
}

it("keeps default border-color resets inside @layer base so Tailwind utilities always win", () => {
  const css = readFileSync(globalCssPath, "utf8");
  const { inBase, outside } = splitBaseLayer(css);

  expect(inBase).toMatch(/:where\(\[class~="border"\]\)\s*\{\s*border-color:\s*var\(--border\);/);
  expect(inBase).toMatch(
    /:where\(\s*button,\s*input,\s*textarea,\s*select,\s*summary\s*\)\s*\{\s*border-color:\s*var\(--border\);/
  );

  expect(outside).not.toMatch(/:where\(\[class~="border"\]\)/);
  expect(outside).not.toMatch(/:where\(\s*button,\s*input,\s*textarea,\s*select,\s*summary\s*\)/);

  // Keyboard-only focus stripping intentionally remains unlayered.
  expect(outside).toMatch(/:focus:not\(:focus-visible\)/);
});
