import { useEffect } from "react";
import { useNavigate } from "@tanstack/react-router";

/**
 * Mounted only inside ServerContent (after the auth gate passes) when a tab
 * stayed on `/login` while another tab signed in. Moves the browser to `/`.
 */
export function LoginRedirectRoute() {
  const navigate = useNavigate();
  useEffect(() => {
    void navigate({ to: "/", search: true, replace: true });
  }, [navigate]);
  return null;
}
