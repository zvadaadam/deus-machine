import { createContext, useContext, useEffect, useState } from "react";

type Theme = "light" | "dark" | "system";

interface ThemeContextType {
  theme: Theme;
  preference?: Theme;
  setTheme: (theme: Theme) => void;
  actualTheme: "light" | "dark";
}

const ThemeContext = createContext<ThemeContextType | undefined>(undefined);

function storedTheme(): Theme | undefined {
  const value = localStorage.getItem("theme");
  return value === "light" || value === "dark" || value === "system" ? value : undefined;
}

export function ThemeProvider({ children }: { children: React.ReactNode }) {
  const [preference, setThemeState] = useState(storedTheme);
  const theme = preference ?? "system";

  useEffect(() => {
    const sync = (event: StorageEvent) => {
      if (event.storageArea === localStorage && (event.key === "theme" || event.key === null)) {
        setThemeState(storedTheme());
      }
    };
    window.addEventListener("storage", sync);
    return () => window.removeEventListener("storage", sync);
  }, []);

  const [systemTheme, setSystemTheme] = useState<"light" | "dark">(() =>
    window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light"
  );
  const actualTheme: "light" | "dark" = theme === "system" ? systemTheme : theme;

  useEffect(() => {
    const root = window.document.documentElement;

    // Suppress color transitions during theme switch to prevent flash
    const applyThemeClass = (newTheme: "light" | "dark") => {
      root.setAttribute("data-theme-switching", "");
      root.classList.remove("light", "dark");
      root.classList.add(newTheme);
      // Re-enable transitions after paint settles (double-rAF)
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          root.removeAttribute("data-theme-switching");
        });
      });
    };

    applyThemeClass(actualTheme);

    if (theme !== "system") return undefined;

    const mediaQuery = window.matchMedia("(prefers-color-scheme: dark)");
    const listener = (e: MediaQueryListEvent) => {
      const newTheme = e.matches ? "dark" : "light";
      setSystemTheme(newTheme);
      applyThemeClass(newTheme);
    };
    mediaQuery.addEventListener("change", listener);
    return () => mediaQuery.removeEventListener("change", listener);
  }, [theme, actualTheme]);

  const setTheme = (newTheme: Theme) => {
    localStorage.setItem("theme", newTheme);
    setThemeState(newTheme);
  };

  return (
    <ThemeContext.Provider value={{ theme, preference, setTheme, actualTheme }}>
      {children}
    </ThemeContext.Provider>
  );
}

export function useTheme() {
  const context = useContext(ThemeContext);
  if (context === undefined) {
    throw new Error("useTheme must be used within a ThemeProvider");
  }
  return context;
}
