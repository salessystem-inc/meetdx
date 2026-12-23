import React, { useEffect, useRef, useState } from "react";
import {
  getLanguageDisplayName,
  type LanguageOption,
  type Locale,
  type MessageKey,
} from "../i18n/messages";
import type { ThemeMode } from "../media/themeStore";
import {
  CheckIcon,
  ChevronDownIcon,
  GlobeIcon,
  MoonIcon,
  SunIcon,
} from "./Icons";

export interface LanguageThemeBarProps {
  locale: Locale;
  languages: ReadonlyArray<LanguageOption>;
  theme: ThemeMode;
  t: (key: MessageKey, params?: Record<string, string | number>) => string;
  onSelectLocale: (code: Locale) => void;
  onImportLanguageFile: (file: File) => void | Promise<void>;
  onExportTemplate: () => void | Promise<void>;
  onOpenLanguagesFolder: () => void | Promise<void>;
  onReloadLanguages: () => void | Promise<void>;
  onSelectTheme: (theme: ThemeMode) => void;
}

export const LanguageThemeBar: React.FC<LanguageThemeBarProps> = ({
  locale,
  languages,
  theme,
  t,
  onSelectLocale,
  onImportLanguageFile,
  onExportTemplate,
  onOpenLanguagesFolder,
  onReloadLanguages,
  onSelectTheme,
}) => {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (ev: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(ev.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const currentDisplay = getLanguageDisplayName(locale);

  const handleFileChange = (ev: React.ChangeEvent<HTMLInputElement>) => {
    const file = ev.target.files?.[0];
    ev.target.value = "";
    if (!file) return;
    void onImportLanguageFile(file);
  };

  return (
    <div className="lang-theme-cluster" ref={rootRef}>
      <div className="lang-menu-wrap">
        <button
          type="button"
          className={`lang-dropdown-btn${open ? " is-open" : ""}`}
          data-testid="language-menu-btn"
          aria-haspopup="menu"
          aria-expanded={open}
          aria-label={t("langMenuAriaLabel")}
          onClick={() => setOpen((prev) => !prev)}
        >
          <GlobeIcon size={16} className="ui-icon lang-globe-icon" />
          <span className="lang-dropdown-label">{currentDisplay}</span>
          <ChevronDownIcon size={13} className="ui-icon lang-caret-icon" />
        </button>

        <input
          ref={fileInputRef}
          type="file"
          accept=".json,application/json"
          data-testid="lang-file-input"
          style={{ display: "none" }}
          onChange={handleFileChange}
        />

        {open && (
          <div
            className="lang-menu-dropdown"
            role="menu"
            data-testid="language-menu-dropdown"
          >
            {languages.map((lang) => {
              const isSelected = lang.code === locale;
              return (
                <button
                  key={lang.code}
                  type="button"
                  role="menuitemradio"
                  aria-checked={isSelected}
                  className={`lang-menu-item${isSelected ? " is-selected" : ""}`}
                  data-testid={`lang-option-${lang.code}`}
                  onClick={() => {
                    onSelectLocale(lang.code);
                    setOpen(false);
                  }}
                >
                  <span className={`lang-check-box${isSelected ? " is-checked" : ""}`}>
                    {isSelected && <CheckIcon size={13} />}
                  </span>
                  <span className="lang-menu-text">
                    {lang.name} ({lang.code})
                  </span>
                </button>
              );
            })}

            <div className="lang-menu-divider" role="separator" />

            <button
              type="button"
              role="menuitem"
              className="lang-menu-item"
              data-testid="lang-add-btn"
              onClick={() => {
                setOpen(false);
                fileInputRef.current?.click();
              }}
            >
              <span className="lang-check-box" aria-hidden="true" />
              <span className="lang-menu-text">{t("langMenuAddJson")}</span>
            </button>

            <button
              type="button"
              role="menuitem"
              className="lang-menu-item"
              data-testid="lang-export-template-btn"
              onClick={() => {
                setOpen(false);
                void onExportTemplate();
              }}
            >
              <span className="lang-check-box" aria-hidden="true" />
              <span className="lang-menu-text">{t("langMenuExportTemplate")}</span>
            </button>

            <button
              type="button"
              role="menuitem"
              className="lang-menu-item"
              data-testid="lang-open-folder-btn"
              onClick={() => {
                setOpen(false);
                void onOpenLanguagesFolder();
              }}
            >
              <span className="lang-check-box" aria-hidden="true" />
              <span className="lang-menu-text">{t("langMenuOpenFolder")}</span>
            </button>

            <button
              type="button"
              role="menuitem"
              className="lang-menu-item"
              data-testid="lang-reload-btn"
              onClick={() => {
                setOpen(false);
                void onReloadLanguages();
              }}
            >
              <span className="lang-check-box" aria-hidden="true" />
              <span className="lang-menu-text">{t("langMenuReload")}</span>
            </button>
          </div>
        )}
      </div>

      <span className="toolbar-sep" aria-hidden="true" />

      <div className="theme-segment" role="group" aria-label="Theme">
        <button
          type="button"
          className={`theme-seg-btn theme-seg-sun${theme === "light" ? " is-active" : ""}`}
          data-testid="theme-light-btn"
          aria-pressed={theme === "light"}
          title={t("themeLightTitle")}
          aria-label={t("themeLightTitle")}
          onClick={() => onSelectTheme("light")}
        >
          <SunIcon size={16} />
        </button>
        <button
          type="button"
          className={`theme-seg-btn theme-seg-moon${theme === "dark" ? " is-active" : ""}`}
          data-testid="theme-dark-btn"
          aria-pressed={theme === "dark"}
          title={t("themeDarkTitle")}
          aria-label={t("themeDarkTitle")}
          onClick={() => onSelectTheme("dark")}
        >
          <MoonIcon size={15} />
        </button>
      </div>
    </div>
  );
};
