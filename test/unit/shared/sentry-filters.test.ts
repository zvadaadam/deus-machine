import { expect, it } from "vitest";
import { beforeBreadcrumb, beforeSend } from "@shared/lib/sentry-filters";

it("drops console and UI breadcrumbs and keeps the others", () => {
  expect(beforeBreadcrumb({ category: "console" })).toBeNull();
  expect(beforeBreadcrumb({ category: "ui.click" })).toBeNull();
  const request = { category: "http", message: "Request completed" };
  expect(beforeBreadcrumb(request)).toBe(request);
  const uncategorized = { message: "Started" };
  expect(beforeBreadcrumb(uncategorized)).toBe(uncategorized);
});

it.each([
  ["/?deus_login_state=x#token=FAKE-SESSION-TOKEN", "/?deus_login_state=x"],
  ["/s/abc123#pair=FAKE+CODE", "/s/abc123"],
])("keeps the fragment of %s out of breadcrumbs and events", (address, kept) => {
  const navigation = (from: string, to: string) => ({
    category: "navigation",
    data: { from, to },
  });
  expect(beforeBreadcrumb(navigation(address, "/"))).toEqual(navigation(kept, "/"));
  expect(beforeBreadcrumb(navigation("/", address))).toEqual(navigation("/", kept));

  const event = (path: string) => ({
    type: undefined,
    request: { url: `https://deus.test${path}` },
  });
  expect(beforeSend(event(address))).toEqual(event(kept));
});
