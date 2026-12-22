import { test, expect } from "@playwright/test";
import fs from "node:fs";
import { fixtures } from "../scenarios.mjs";
import { extract } from "../../annotations/lib/anchor.mjs";
for (const f of fixtures)
  test("2 parity " + f, async ({ page }) => {
    const doc = extract(
      fs.readFileSync("tests/fixtures/" + f, "utf8"),
      f.endsWith("html") ? "html" : "markdown",
    );
    await page.setContent(doc.html);
    expect(
      await page.evaluate(
        async (src) =>
          (
            await import(
              URL.createObjectURL(new Blob([src], { type: "text/javascript" }))
            )
          ).walk(document.body).plain,
        fs.readFileSync("annotations/lib/text.mjs", "utf8"),
      ),
    ).toEqual(doc.plain);
  });
