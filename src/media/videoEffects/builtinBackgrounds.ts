import type { BuiltinBackgroundCategory, BuiltinBackgroundItem, BuiltinBackgroundSubcategory } from "./types";

export const DEFAULT_VIRTUAL_BACKGROUND_ID = "builtin_biz_bright_office";

export const BUSINESS_HOME_30_COLLECTION_ID = "business-home-30";

export const BUILTIN_BACKGROUNDS: ReadonlyArray<BuiltinBackgroundItem> = [
  {
    id: "builtin_biz_bright_office",
    category: "business",
    subcategory: "corporate_office",
    labelKey: "bgBizBrightOffice",
    url: "./backgrounds/biz_bright_office.webp?v=7e8e79659e5d",
    thumbnailUrl: "./backgrounds/thumbnails/biz_bright_office.webp?v=3257a9f11db9",
    containsPeople: false,
    mediaType: "image",
    builtin: true,
  },
  {
    id: "builtin_biz_modern_meeting",
    category: "business",
    subcategory: "meeting_reception",
    labelKey: "bgBizModernMeeting",
    url: "./backgrounds/biz_modern_meeting.webp?v=196fdc78181f",
    thumbnailUrl: "./backgrounds/thumbnails/biz_modern_meeting.webp?v=f078ce0ecf42",
    containsPeople: false,
    mediaType: "image",
    builtin: true,
  },
  {
    id: "builtin_biz_executive_lounge",
    category: "business",
    subcategory: "lounge_training",
    labelKey: "bgBizExecutiveLounge",
    url: "./backgrounds/biz_executive_lounge.webp?v=fc132d04212b",
    thumbnailUrl: "./backgrounds/thumbnails/biz_executive_lounge.webp?v=e5e9e39916b0",
    containsPeople: false,
    mediaType: "image",
    builtin: true,
  },
  {
    id: "builtin_biz_simple_study",
    category: "business",
    subcategory: "corporate_office",
    labelKey: "bgBizSimpleStudy",
    url: "./backgrounds/biz_simple_study.webp?v=ae65075cb65e",
    thumbnailUrl: "./backgrounds/thumbnails/biz_simple_study.webp?v=17b4176b86c6",
    containsPeople: false,
    mediaType: "image",
    builtin: true,
  },
  { id: "builtin_biz_minimal_office", category: "business", subcategory: "corporate_office", labelKey: "bgBizMinimalOffice", url: "./backgrounds/biz_minimal_office.webp", containsPeople: false, mediaType: "image", builtin: true },
  { id: "builtin_simple_white", category: "simple", labelKey: "bgSimpleWhite", url: "./backgrounds/simple_white.webp", containsPeople: false, mediaType: "image", builtin: true },
  { id: "builtin_simple_light_gray", category: "simple", labelKey: "bgSimpleLightGray", url: "./backgrounds/simple_light_gray.webp", containsPeople: false, mediaType: "image", builtin: true },
  { id: "builtin_simple_dark_gray", category: "simple", labelKey: "bgSimpleDarkGray", url: "./backgrounds/simple_dark_gray.webp", containsPeople: false, mediaType: "image", builtin: true },
  { id: "builtin_simple_navy_blue", category: "simple", labelKey: "bgSimpleNavyBlue", url: "./backgrounds/simple_navy_blue.webp", containsPeople: false, mediaType: "image", builtin: true },
  { id: "builtin_grad_blue", category: "gradient", labelKey: "bgGradBlue", url: "./backgrounds/grad_blue.webp", containsPeople: false, mediaType: "image", builtin: true },
  { id: "builtin_grad_green", category: "gradient", labelKey: "bgGradGreen", url: "./backgrounds/grad_green.webp", containsPeople: false, mediaType: "image", builtin: true },
  { id: "builtin_grad_meetdx", category: "gradient", labelKey: "bgGradMeetdx", url: "./backgrounds/grad_meetdx.webp", containsPeople: false, mediaType: "image", builtin: true },
  // v0.9.2 Collection: business-home-30-20261230-r1 (20 Business/Office + 10 Home still WebP images)
  {
    id: "builtin_biz20_01_headquarters_skyline",
    category: "business",
    subcategory: "corporate_office",
    collectionId: "business-home-30",
    labelKey: "bgColBiz01",
    url: "./backgrounds/collections/business-home-30/biz20_01_headquarters_skyline.webp?v=eebf9137c239",
    thumbnailUrl: "./backgrounds/collections/business-home-30/thumbnails/biz20_01_headquarters_skyline.webp?v=794bd159a85d",
    containsPeople: false,
    mediaType: "image",
    builtin: true,
  },
  {
    id: "builtin_biz20_02_global_glass_office",
    category: "business",
    subcategory: "corporate_office",
    collectionId: "business-home-30",
    labelKey: "bgColBiz02",
    url: "./backgrounds/collections/business-home-30/biz20_02_global_glass_office.webp?v=9687f9804252",
    thumbnailUrl: "./backgrounds/collections/business-home-30/thumbnails/biz20_02_global_glass_office.webp?v=ddeb9ae93da6",
    containsPeople: false,
    mediaType: "image",
    builtin: true,
  },
  {
    id: "builtin_biz20_03_engineering_team",
    category: "business",
    subcategory: "dev_research",
    collectionId: "business-home-30",
    labelKey: "bgColBiz03",
    url: "./backgrounds/collections/business-home-30/biz20_03_engineering_team.webp?v=096d522e6b9c",
    thumbnailUrl: "./backgrounds/collections/business-home-30/thumbnails/biz20_03_engineering_team.webp?v=70a666183b89",
    containsPeople: true,
    mediaType: "image",
    builtin: true,
  },
  {
    id: "builtin_biz20_04_startup_activity",
    category: "business",
    subcategory: "dev_research",
    collectionId: "business-home-30",
    labelKey: "bgColBiz04",
    url: "./backgrounds/collections/business-home-30/biz20_04_startup_activity.webp?v=ea1938803679",
    thumbnailUrl: "./backgrounds/collections/business-home-30/thumbnails/biz20_04_startup_activity.webp?v=6f37bddf1325",
    containsPeople: true,
    mediaType: "image",
    builtin: true,
  },
  {
    id: "builtin_biz20_05_software_workspace",
    category: "business",
    subcategory: "dev_research",
    collectionId: "business-home-30",
    labelKey: "bgColBiz05",
    url: "./backgrounds/collections/business-home-30/biz20_05_software_workspace.webp?v=aa203f36e3d0",
    thumbnailUrl: "./backgrounds/collections/business-home-30/thumbnails/biz20_05_software_workspace.webp?v=6bac900bb988",
    containsPeople: true,
    mediaType: "image",
    builtin: true,
  },
  {
    id: "builtin_biz20_06_server_operations",
    category: "business",
    subcategory: "dev_research",
    collectionId: "business-home-30",
    labelKey: "bgColBiz06",
    url: "./backgrounds/collections/business-home-30/biz20_06_server_operations.webp?v=c17f27410895",
    thumbnailUrl: "./backgrounds/collections/business-home-30/thumbnails/biz20_06_server_operations.webp?v=7004b7bc7e91",
    containsPeople: false,
    mediaType: "image",
    builtin: true,
  },
  {
    id: "builtin_biz20_07_boardroom",
    category: "business",
    subcategory: "meeting_reception",
    collectionId: "business-home-30",
    labelKey: "bgColBiz07",
    url: "./backgrounds/collections/business-home-30/biz20_07_boardroom.webp?v=e084f6dfd4f5",
    thumbnailUrl: "./backgrounds/collections/business-home-30/thumbnails/biz20_07_boardroom.webp?v=b368c489e9f5",
    containsPeople: false,
    mediaType: "image",
    builtin: true,
  },
  {
    id: "builtin_biz20_08_executive_night",
    category: "business",
    subcategory: "corporate_office",
    collectionId: "business-home-30",
    labelKey: "bgColBiz08",
    url: "./backgrounds/collections/business-home-30/biz20_08_executive_night.webp?v=6f290daa4580",
    thumbnailUrl: "./backgrounds/collections/business-home-30/thumbnails/biz20_08_executive_night.webp?v=8cf7ffee10e0",
    containsPeople: false,
    mediaType: "image",
    builtin: true,
  },
  {
    id: "builtin_biz20_09_consulting_room",
    category: "business",
    subcategory: "meeting_reception",
    collectionId: "business-home-30",
    labelKey: "bgColBiz09",
    url: "./backgrounds/collections/business-home-30/biz20_09_consulting_room.webp?v=a7708b8921a9",
    thumbnailUrl: "./backgrounds/collections/business-home-30/thumbnails/biz20_09_consulting_room.webp?v=299ff29353d3",
    containsPeople: false,
    mediaType: "image",
    builtin: true,
  },
  {
    id: "builtin_biz20_10_green_office",
    category: "business",
    subcategory: "corporate_office",
    collectionId: "business-home-30",
    labelKey: "bgColBiz10",
    url: "./backgrounds/collections/business-home-30/biz20_10_green_office.webp?v=56ce351d4b64",
    thumbnailUrl: "./backgrounds/collections/business-home-30/thumbnails/biz20_10_green_office.webp?v=dd844f274311",
    containsPeople: false,
    mediaType: "image",
    builtin: true,
  },
  {
    id: "builtin_biz20_11_corporate_reception",
    category: "business",
    subcategory: "lounge_training",
    collectionId: "business-home-30",
    labelKey: "bgColBiz11",
    url: "./backgrounds/collections/business-home-30/biz20_11_corporate_reception.webp?v=f88818a7a5ce",
    thumbnailUrl: "./backgrounds/collections/business-home-30/thumbnails/biz20_11_corporate_reception.webp?v=122c9cdc3b5a",
    containsPeople: false,
    mediaType: "image",
    builtin: true,
  },
  {
    id: "builtin_biz20_12_hospitality_lounge",
    category: "business",
    subcategory: "lounge_training",
    collectionId: "business-home-30",
    labelKey: "bgColBiz12",
    url: "./backgrounds/collections/business-home-30/biz20_12_hospitality_lounge.webp?v=af2731b928d7",
    thumbnailUrl: "./backgrounds/collections/business-home-30/thumbnails/biz20_12_hospitality_lounge.webp?v=489d7b06aaa0",
    containsPeople: false,
    mediaType: "image",
    builtin: true,
  },
  {
    id: "builtin_biz20_13_japanese_garden",
    category: "business",
    subcategory: "meeting_reception",
    collectionId: "business-home-30",
    labelKey: "bgColBiz13",
    url: "./backgrounds/collections/business-home-30/biz20_13_japanese_garden.webp?v=a4dff15710a4",
    thumbnailUrl: "./backgrounds/collections/business-home-30/thumbnails/biz20_13_japanese_garden.webp?v=5bb89d232a10",
    containsPeople: false,
    mediaType: "image",
    builtin: true,
  },
  {
    id: "builtin_biz20_14_nordic_lounge",
    category: "business",
    subcategory: "lounge_training",
    collectionId: "business-home-30",
    labelKey: "bgColBiz14",
    url: "./backgrounds/collections/business-home-30/biz20_14_nordic_lounge.webp?v=2c18e6a51f05",
    thumbnailUrl: "./backgrounds/collections/business-home-30/thumbnails/biz20_14_nordic_lounge.webp?v=8cfabce08a94",
    containsPeople: false,
    mediaType: "image",
    builtin: true,
  },
  {
    id: "builtin_biz20_15_design_studio",
    category: "business",
    subcategory: "dev_research",
    collectionId: "business-home-30",
    labelKey: "bgColBiz15",
    url: "./backgrounds/collections/business-home-30/biz20_15_design_studio.webp?v=238ae5209d94",
    thumbnailUrl: "./backgrounds/collections/business-home-30/thumbnails/biz20_15_design_studio.webp?v=fbe0bcaf88b7",
    containsPeople: true,
    mediaType: "image",
    builtin: true,
  },
  {
    id: "builtin_biz20_16_focus_meeting_booth",
    category: "business",
    subcategory: "meeting_reception",
    collectionId: "business-home-30",
    labelKey: "bgColBiz16",
    url: "./backgrounds/collections/business-home-30/biz20_16_focus_meeting_booth.webp?v=e14911bfa9ed",
    thumbnailUrl: "./backgrounds/collections/business-home-30/thumbnails/biz20_16_focus_meeting_booth.webp?v=e901d8bb1828",
    containsPeople: false,
    mediaType: "image",
    builtin: true,
  },
  {
    id: "builtin_biz20_17_training_room",
    category: "business",
    subcategory: "lounge_training",
    collectionId: "business-home-30",
    labelKey: "bgColBiz17",
    url: "./backgrounds/collections/business-home-30/biz20_17_training_room.webp?v=ff7e5662d2e6",
    thumbnailUrl: "./backgrounds/collections/business-home-30/thumbnails/biz20_17_training_room.webp?v=75d0d64c7049",
    containsPeople: false,
    mediaType: "image",
    builtin: true,
  },
  {
    id: "builtin_biz20_18_research_center",
    category: "business",
    subcategory: "dev_research",
    collectionId: "business-home-30",
    labelKey: "bgColBiz18",
    url: "./backgrounds/collections/business-home-30/biz20_18_research_center.webp?v=ffed370a92d6",
    thumbnailUrl: "./backgrounds/collections/business-home-30/thumbnails/biz20_18_research_center.webp?v=e621df2ba83f",
    containsPeople: false,
    mediaType: "image",
    builtin: true,
  },
  {
    id: "builtin_biz20_19_harbor_office",
    category: "business",
    subcategory: "corporate_office",
    collectionId: "business-home-30",
    labelKey: "bgColBiz19",
    url: "./backgrounds/collections/business-home-30/biz20_19_harbor_office.webp?v=ec8225bc845d",
    thumbnailUrl: "./backgrounds/collections/business-home-30/thumbnails/biz20_19_harbor_office.webp?v=47506c43d99e",
    containsPeople: false,
    mediaType: "image",
    builtin: true,
  },
  {
    id: "builtin_biz20_20_sapporo_winter_office",
    category: "business",
    subcategory: "corporate_office",
    collectionId: "business-home-30",
    labelKey: "bgColBiz20",
    url: "./backgrounds/collections/business-home-30/biz20_20_sapporo_winter_office.webp?v=663fb9d25af3",
    thumbnailUrl: "./backgrounds/collections/business-home-30/thumbnails/biz20_20_sapporo_winter_office.webp?v=fdc9d6a4c79c",
    containsPeople: false,
    mediaType: "image",
    builtin: true,
  },
  {
    id: "builtin_home10_21_compact_apartment",
    category: "home",
    subcategory: "home_remote",
    collectionId: "business-home-30",
    labelKey: "bgColHome21",
    url: "./backgrounds/collections/business-home-30/home10_21_compact_apartment.webp?v=6dd70ac6a3a6",
    thumbnailUrl: "./backgrounds/collections/business-home-30/thumbnails/home10_21_compact_apartment.webp?v=5121dc5a9f3f",
    containsPeople: false,
    mediaType: "image",
    builtin: true,
  },
  {
    id: "builtin_home10_22_natural_living",
    category: "home",
    subcategory: "home_remote",
    collectionId: "business-home-30",
    labelKey: "bgColHome22",
    url: "./backgrounds/collections/business-home-30/home10_22_natural_living.webp?v=1c3f5c53908c",
    thumbnailUrl: "./backgrounds/collections/business-home-30/thumbnails/home10_22_natural_living.webp?v=94cef35f08e3",
    containsPeople: false,
    mediaType: "image",
    builtin: true,
  },
  {
    id: "builtin_home10_23_scandinavian_apartment",
    category: "home",
    subcategory: "home_remote",
    collectionId: "business-home-30",
    labelKey: "bgColHome23",
    url: "./backgrounds/collections/business-home-30/home10_23_scandinavian_apartment.webp?v=47d0ccbe4312",
    thumbnailUrl: "./backgrounds/collections/business-home-30/thumbnails/home10_23_scandinavian_apartment.webp?v=254bd73c8bbc",
    containsPeople: false,
    mediaType: "image",
    builtin: true,
  },
  {
    id: "builtin_home10_24_white_home_office",
    category: "home",
    subcategory: "home_remote",
    collectionId: "business-home-30",
    labelKey: "bgColHome24",
    url: "./backgrounds/collections/business-home-30/home10_24_white_home_office.webp?v=f8577ac68af0",
    thumbnailUrl: "./backgrounds/collections/business-home-30/thumbnails/home10_24_white_home_office.webp?v=391b1cc149d8",
    containsPeople: false,
    mediaType: "image",
    builtin: true,
  },
  {
    id: "builtin_home10_25_booklined_study",
    category: "home",
    subcategory: "home_remote",
    collectionId: "business-home-30",
    labelKey: "bgColHome25",
    url: "./backgrounds/collections/business-home-30/home10_25_booklined_study.webp?v=cdaf4cffb4d1",
    thumbnailUrl: "./backgrounds/collections/business-home-30/thumbnails/home10_25_booklined_study.webp?v=f32877886f5b",
    containsPeople: false,
    mediaType: "image",
    builtin: true,
  },
  {
    id: "builtin_home10_26_loft_workspace",
    category: "home",
    subcategory: "home_remote",
    collectionId: "business-home-30",
    labelKey: "bgColHome26",
    url: "./backgrounds/collections/business-home-30/home10_26_loft_workspace.webp?v=5e89fcd34f7c",
    thumbnailUrl: "./backgrounds/collections/business-home-30/thumbnails/home10_26_loft_workspace.webp?v=cfac1a24e337",
    containsPeople: false,
    mediaType: "image",
    builtin: true,
  },
  {
    id: "builtin_home10_27_japanese_home",
    category: "home",
    subcategory: "home_remote",
    collectionId: "business-home-30",
    labelKey: "bgColHome27",
    url: "./backgrounds/collections/business-home-30/home10_27_japanese_home.webp?v=cdaab151a073",
    thumbnailUrl: "./backgrounds/collections/business-home-30/thumbnails/home10_27_japanese_home.webp?v=1315297ef8d5",
    containsPeople: false,
    mediaType: "image",
    builtin: true,
  },
  {
    id: "builtin_home10_28_plant_home_office",
    category: "home",
    subcategory: "home_remote",
    collectionId: "business-home-30",
    labelKey: "bgColHome28",
    url: "./backgrounds/collections/business-home-30/home10_28_plant_home_office.webp?v=d19aa47f695b",
    thumbnailUrl: "./backgrounds/collections/business-home-30/thumbnails/home10_28_plant_home_office.webp?v=a6063e0c3724",
    containsPeople: false,
    mediaType: "image",
    builtin: true,
  },
  {
    id: "builtin_home10_29_attic_home_office",
    category: "home",
    subcategory: "home_remote",
    collectionId: "business-home-30",
    labelKey: "bgColHome29",
    url: "./backgrounds/collections/business-home-30/home10_29_attic_home_office.webp?v=0f7bb8352afb",
    thumbnailUrl: "./backgrounds/collections/business-home-30/thumbnails/home10_29_attic_home_office.webp?v=6fec7d4c8ba3",
    containsPeople: false,
    mediaType: "image",
    builtin: true,
  },
  {
    id: "builtin_home10_30_city_apartment",
    category: "home",
    subcategory: "home_remote",
    collectionId: "business-home-30",
    labelKey: "bgColHome30",
    url: "./backgrounds/collections/business-home-30/home10_30_city_apartment.webp?v=f11a0100037d",
    thumbnailUrl: "./backgrounds/collections/business-home-30/thumbnails/home10_30_city_apartment.webp?v=ac46e0c4f51a",
    containsPeople: false,
    mediaType: "image",
    builtin: true,
  },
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

const CATALOG_CATEGORY_TO_SUBCATEGORY: Readonly<Record<string, BuiltinBackgroundSubcategory>> = {
  "企業オフィス": "corporate_office",
  "開発・研究": "dev_research",
  "会議・応接": "meeting_reception",
  "ラウンジ・研修": "lounge_training",
  "個人宅・リモート": "home_remote",
};

function isSafeCollectionWebpUrl(url: unknown): url is string {
  if (typeof url !== "string") return false;
  const trimmed = url.trim();
  if (!trimmed.startsWith("./backgrounds/") || trimmed.includes("..") || trimmed.includes("public/")) {
    return false;
  }
  const [pathPart] = trimmed.split("?");
  return pathPart.endsWith(".webp") && isLocalOnlyAssetUrl(trimmed);
}

/**
 * v0.9.2: Strictly validates a `collection.json` manifest object without blindly casting arbitrary strings.
 * Rejects non-image types, non-boolean `contains_people`, unknown categories, external URLs, and path traversals.
 */
export function parseBackgroundCollectionManifest(
  raw: unknown,
  collectionId = BUSINESS_HOME_30_COLLECTION_ID
): BuiltinBackgroundItem[] {
  if (!raw || typeof raw !== "object") return [];
  const obj = raw as Record<string, unknown>;
  if (!Array.isArray(obj.assets)) return [];
  const seen = new Set<string>();
  const out: BuiltinBackgroundItem[] = [];

  for (const item of obj.assets) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (rec.type !== "image") continue;
    if (typeof rec.id !== "string" || !/^builtin_[a-z0-9_]+$/.test(rec.id) || seen.has(rec.id)) {
      continue;
    }
    if (rec.collection !== "business" && rec.collection !== "home") continue;
    if (typeof rec.contains_people !== "boolean") continue;
    if (!isSafeCollectionWebpUrl(rec.url) || !isSafeCollectionWebpUrl(rec.thumbnailUrl)) continue;
    const subcat =
      typeof rec.catalog_category === "string"
        ? CATALOG_CATEGORY_TO_SUBCATEGORY[rec.catalog_category]
        : undefined;
    const existing = findBuiltinBackground(rec.id);
    seen.add(rec.id);
    out.push({
      id: rec.id,
      category: rec.collection as BuiltinBackgroundCategory,
      ...(subcat ? { subcategory: subcat } : {}),
      collectionId,
      labelKey: existing?.labelKey ?? rec.id,
      url: rec.url.trim(),
      thumbnailUrl: rec.thumbnailUrl.trim(),
      containsPeople: rec.contains_people,
      mediaType: "image",
      builtin: true,
    });
  }
  return out;
}
