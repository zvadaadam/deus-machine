import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { AddProjectAction } from "@/features/repository/lib/addProject";
import { AddProject } from "@/features/sidebar/ui/AddProject";

const render = (first: boolean, actions: AddProjectAction[]) =>
  renderToStaticMarkup(createElement(AddProject, { first, actions, handlers: {} }));
const local: AddProjectAction[] = ["open-local", "clone", "start-new"];

describe("the sidebar's Add project", () => {
  it("is the action itself where there is one way to add (a cloud organization)", () => {
    expect(render(true, ["add-from-github"])).not.toContain("aria-haspopup");
  });

  it("opens a menu on this computer, where there are several", () => {
    expect(render(true, local)).toContain('aria-haspopup="menu"');
    expect(render(false, local)).toContain('aria-haspopup="menu"');
  });

  it("is in words until there is a project, then the heading's plus", () => {
    expect(render(true, local)).toContain(">Add project</span>");
    expect(render(false, local)).not.toContain(">Add project<");
    expect(render(false, local)).toContain('aria-label="Add project"');
  });
});
