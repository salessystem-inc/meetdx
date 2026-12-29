import type { BuiltinBackgroundItem } from "./types";

export const DEFAULT_VIRTUAL_BACKGROUND_ID = "builtin_biz_bright_office";

export const BUILTIN_BACKGROUNDS: ReadonlyArray<BuiltinBackgroundItem> = [
  {
    id: "builtin_biz_bright_office",
    category: "business",
    labelKey: "bgBizBrightOffice",
    url: "./backgrounds/biz_bright_office.webp?v=7e8e79659e5d",
    thumbnailUrl: "./backgrounds/thumbnails/biz_bright_office.webp?v=3257a9f11db9",
    builtin: true,
  },
  {
    id: "builtin_biz_modern_meeting",
    category: "business",
    labelKey: "bgBizModernMeeting",
    url: "./backgrounds/biz_modern_meeting.webp?v=196fdc78181f",
    thumbnailUrl: "./backgrounds/thumbnails/biz_modern_meeting.webp?v=f078ce0ecf42",
    builtin: true,
  },
  {
    id: "builtin_biz_executive_lounge",
    category: "business",
    labelKey: "bgBizExecutiveLounge",
    url: "./backgrounds/biz_executive_lounge.webp?v=fc132d04212b",
    thumbnailUrl: "./backgrounds/thumbnails/biz_executive_lounge.webp?v=e5e9e39916b0",
    builtin: true,
  },
  {
    id: "builtin_biz_simple_study",
    category: "business",
    labelKey: "bgBizSimpleStudy",
    url: "./backgrounds/biz_simple_study.webp?v=ae65075cb65e",
    thumbnailUrl: "./backgrounds/thumbnails/biz_simple_study.webp?v=17b4176b86c6",
    builtin: true,
  },
  { id: "builtin_biz_minimal_office", category: "business", labelKey: "bgBizMinimalOffice", url: "./backgrounds/biz_minimal_office.webp", builtin: true },
  { id: "builtin_simple_white", category: "simple", labelKey: "bgSimpleWhite", url: "./backgrounds/simple_white.webp", builtin: true },
  { id: "builtin_simple_light_gray", category: "simple", labelKey: "bgSimpleLightGray", url: "./backgrounds/simple_light_gray.webp", builtin: true },
  { id: "builtin_simple_dark_gray", category: "simple", labelKey: "bgSimpleDarkGray", url: "./backgrounds/simple_dark_gray.webp", builtin: true },
  { id: "builtin_simple_navy_blue", category: "simple", labelKey: "bgSimpleNavyBlue", url: "./backgrounds/simple_navy_blue.webp", builtin: true },
  { id: "builtin_grad_blue", category: "gradient", labelKey: "bgGradBlue", url: "./backgrounds/grad_blue.webp", builtin: true },
  { id: "builtin_grad_green", category: "gradient", labelKey: "bgGradGreen", url: "./backgrounds/grad_green.webp", builtin: true },
  { id: "builtin_grad_meetdx", category: "gradient", labelKey: "bgGradMeetdx", url: "./backgrounds/grad_meetdx.webp", builtin: true },
];

export function findBuiltinBackground(id: string | null | undefined): BuiltinBackgroundItem | null {
  if (!id) return null;
  return BUILTIN_BACKGROUNDS.find((b) => b.id === id) ?? null;
}

export function isLocalOnlyAssetUrl(url: string): boolean {
  const trimmed = url.trim();
  if (!trimmed) return false;
  if (/^data:image\/(?:jpeg|png|webp);base64,/i.test(trimmed)) return true;
  if (/^blob:/i.test(trimmed)) return true;
  if (trimmed.startsWith("./") || (trimmed.startsWith("/") && !trimmed.startsWith("//"))) {
    return !trimmed.includes("..");
  }
  return false;
}
