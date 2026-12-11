import { createBrowserHistory } from "@tanstack/react-router";

let history: ReturnType<typeof createBrowserHistory> | undefined;
export const appHistory = () => (history ??= createBrowserHistory());

/** Navigate within the web router SPA without a full-page reload. */
export function navigateWebPath(path: string): void {
  appHistory().push(path);
}
