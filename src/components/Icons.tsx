import React from "react";

interface IconProps {
  size?: number;
  className?: string;
}

const BaseSvg: React.FC<
  IconProps & { children: React.ReactNode; viewBox?: string }
> = ({ size = 18, className = "ui-icon", viewBox = "0 0 24 24", children }) => (
  <svg
    width={size}
    height={size}
    viewBox={viewBox}
    fill="none"
    stroke="currentColor"
    strokeWidth="1.9"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={className}
    aria-hidden="true"
  >
    {children}
  </svg>
);

export const SunIcon: React.FC<IconProps> = (p) => (
  <BaseSvg {...p}>
    <circle cx="12" cy="12" r="4" />
    <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41" />
  </BaseSvg>
);

export const MoonIcon: React.FC<IconProps> = (p) => (
  <BaseSvg {...p}>
    <path d="M21 12.79A9 9 0 1 1 11.21 3a7 7 0 0 0 9.79 9.79Z" />
  </BaseSvg>
);

export const GlobeIcon: React.FC<IconProps> = (p) => (
  <BaseSvg {...p}>
    <circle cx="12" cy="12" r="9.5" />
    <path d="M2.5 12h19M12 2.5a14.5 14.5 0 0 1 0 19M12 2.5a14.5 14.5 0 0 0 0 19" />
  </BaseSvg>
);

export const MicIcon: React.FC<IconProps> = (p) => (
  <BaseSvg {...p}>
    <rect x="9" y="2.5" width="6" height="11.5" rx="3" />
    <path d="M5 10.5a7 7 0 0 0 14 0M12 17.5v4M8.5 21.5h7" />
  </BaseSvg>
);

export const MicOffIcon: React.FC<IconProps> = (p) => (
  <BaseSvg {...p}>
    <path d="M9 9v2a3 3 0 0 0 5.12 2.12M15 9.34V5.5a3 3 0 0 0-5.94-.6" />
    <path d="M17 16.95A7 7 0 0 1 5 10.5M19 10.5a7 7 0 0 1-.42 2.4M12 17.5v4M8.5 21.5h7M2.5 2.5l19 19" />
  </BaseSvg>
);

export const VideoIcon: React.FC<IconProps> = (p) => (
  <BaseSvg {...p}>
    <rect x="2.5" y="6" width="14" height="12" rx="2.5" />
    <path d="m16.5 10 5-3v10l-5-3" />
  </BaseSvg>
);

export const VideoOffIcon: React.FC<IconProps> = (p) => (
  <BaseSvg {...p}>
    <path d="M10.66 6H14a2.5 2.5 0 0 1 2.5 2.5v2.34l5-2.84v10l-3.4-1.93M16.5 16.5a2.5 2.5 0 0 1-2.5 1.5H5a2.5 2.5 0 0 1-2.5-2.5v-7A2.5 2.5 0 0 1 5 6h.66M2.5 2.5l19 19" />
  </BaseSvg>
);

export const ScreenShareIcon: React.FC<IconProps> = (p) => (
  <BaseSvg {...p}>
    <rect x="2.5" y="4" width="19" height="13" rx="2" />
    <path d="M8 20.5h8M12 17v3.5M12 13.5V8M9.5 10.5 12 8l2.5 2.5" />
  </BaseSvg>
);

export const RecordIcon: React.FC<IconProps> = (p) => (
  <BaseSvg {...p}>
    <circle cx="12" cy="12" r="8.5" />
    <circle cx="12" cy="12" r="3.5" fill="currentColor" stroke="none" />
  </BaseSvg>
);

export const HandIcon: React.FC<IconProps> = (p) => (
  <BaseSvg {...p}>
    <path d="M18 11V6a1.5 1.5 0 0 0-3 0v4M15 9.5V4.5a1.5 1.5 0 0 0-3 0V10M12 10V5.5a1.5 1.5 0 0 0-3 0V12" />
    <path d="M9 12.5V9a1.5 1.5 0 0 0-3 0v5.5a6.5 6.5 0 0 0 13 0V11a1.5 1.5 0 0 0-1-1.41" />
  </BaseSvg>
);

export const PaperclipIcon: React.FC<IconProps> = (p) => (
  <BaseSvg {...p}>
    <path d="m21.44 11.05-8.49 8.49a5.5 5.5 0 0 1-7.78-7.78l8.49-8.49a3.5 3.5 0 0 1 4.95 4.95l-8.49 8.49a1.5 1.5 0 0 1-2.12-2.12l7.78-7.78" />
  </BaseSvg>
);

export const SlidersIcon: React.FC<IconProps> = (p) => (
  <BaseSvg {...p}>
    <path d="M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M2 14h4M10 8h4M18 16h4" />
  </BaseSvg>
);

export const PhoneOffIcon: React.FC<IconProps> = (p) => (
  <BaseSvg {...p}>
    <path d="M10.68 13.31a16 16 0 0 0 3.41 2.6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7 2 2 0 0 1 1.72 2v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.42 19.42 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91" />
    <path d="M2.5 2.5 21.5 21.5" />
  </BaseSvg>
);

export const CopyIcon: React.FC<IconProps> = (p) => (
  <BaseSvg {...p}>
    <rect x="9" y="9" width="12" height="12" rx="2" />
    <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
  </BaseSvg>
);

export const CheckIcon: React.FC<IconProps> = (p) => (
  <BaseSvg {...p}>
    <path d="M20 6 9 17l-5-5" />
  </BaseSvg>
);

export const LockIcon: React.FC<IconProps> = (p) => (
  <BaseSvg {...p}>
    <rect x="4.5" y="11" width="15" height="10" rx="2" />
    <path d="M8 11V7a4 4 0 0 1 8 0v4" />
  </BaseSvg>
);

export const UnlockIcon: React.FC<IconProps> = (p) => (
  <BaseSvg {...p}>
    <rect x="4.5" y="11" width="15" height="10" rx="2" />
    <path d="M8 11V7a4 4 0 0 1 7.6-1.7" />
  </BaseSvg>
);

export const UsersIcon: React.FC<IconProps> = (p) => (
  <BaseSvg {...p}>
    <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
    <circle cx="9" cy="7" r="3.5" />
    <path d="M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a3.5 3.5 0 0 1 0 6.75" />
  </BaseSvg>
);

export const MessageSquareIcon: React.FC<IconProps> = (p) => (
  <BaseSvg {...p}>
    <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
  </BaseSvg>
);

export const SendIcon: React.FC<IconProps> = (p) => (
  <BaseSvg {...p}>
    <path d="M22 2 11 13M22 2l-7 20-4-9-9-4 20-7Z" />
  </BaseSvg>
);

export const ShieldCheckIcon: React.FC<IconProps> = (p) => (
  <BaseSvg {...p}>
    <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z" />
    <path d="m9 12 2 2 4-4" />
  </BaseSvg>
);

export const VolumeIcon: React.FC<IconProps> = (p) => (
  <BaseSvg {...p}>
    <path d="M11 5 6 9H2v6h4l5 4V5Z" />
    <path d="M15.54 8.46a5 5 0 0 1 0 7.07M19.07 4.93a10 10 0 0 1 0 14.14" />
  </BaseSvg>
);

export const DownloadIcon: React.FC<IconProps> = (p) => (
  <BaseSvg {...p}>
    <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M7 10l5 5 5-5M12 15V3" />
  </BaseSvg>
);

export const RefreshIcon: React.FC<IconProps> = (p) => (
  <BaseSvg {...p}>
    <path d="M21 12a9 9 0 1 1-2.64-6.36L21 8" />
    <path d="M21 3v5h-5" />
  </BaseSvg>
);

export const XIcon: React.FC<IconProps> = (p) => (
  <BaseSvg {...p}>
    <path d="M18 6 6 18M6 6l12 12" />
  </BaseSvg>
);

export const PlusIcon: React.FC<IconProps> = (p) => (
  <BaseSvg {...p}>
    <path d="M12 5v14M5 12h14" />
  </BaseSvg>
);

export const ClockIcon: React.FC<IconProps> = (p) => (
  <BaseSvg {...p}>
    <circle cx="12" cy="12" r="9.5" />
    <path d="M12 7v5l3 2" />
  </BaseSvg>
);

export const ChevronDownIcon: React.FC<IconProps> = (p) => (
  <BaseSvg {...p}>
    <path d="m6 9 6 6 6-6" />
  </BaseSvg>
);

export const ServerIcon: React.FC<IconProps> = (p) => (
  <BaseSvg {...p}>
    <rect x="2.5" y="3" width="19" height="7" rx="2" />
    <rect x="2.5" y="14" width="19" height="7" rx="2" />
    <path d="M6.5 6.5h.01M6.5 17.5h.01" />
  </BaseSvg>
);

export const NetworkIcon: React.FC<IconProps> = (p) => (
  <BaseSvg {...p}>
    <rect x="9" y="2.5" width="6" height="5" rx="1" />
    <rect x="2.5" y="16.5" width="6" height="5" rx="1" />
    <rect x="15.5" y="16.5" width="6" height="5" rx="1" />
    <path d="M12 7.5v4.5M5.5 16.5v-2.5a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v2.5" />
  </BaseSvg>
);

export const SparklesIcon: React.FC<IconProps> = (p) => (
  <BaseSvg {...p}>
    <path d="m12 3-1.9 5.8a2 2 0 0 1-1.3 1.3L3 12l5.8 1.9a2 2 0 0 1 1.3 1.3L12 21l1.9-5.8a2 2 0 0 1 1.3-1.3L21 12l-5.8-1.9a2 2 0 0 1-1.3-1.3L12 3Z" />
  </BaseSvg>
);

export const ImagePlusIcon: React.FC<IconProps> = (p) => (
  <BaseSvg {...p}>
    <rect x="3" y="4" width="18" height="16" rx="2" />
    <circle cx="8.5" cy="9.5" r="1.5" />
    <path d="m21 15-4.5-4.5L7 20" />
    <path d="M16 4v5M13.5 6.5h5" />
  </BaseSvg>
);

export const PipetteIcon: React.FC<IconProps> = (p) => (
  <BaseSvg {...p}>
    <path d="m2 22 1-1h3l9-9" />
    <path d="M3 21v-3l9-9" />
    <path d="m15 6 3.4-3.4a2.1 2.1 0 1 1 3 3L18 9l.4.4a2.1 2.1 0 1 1-3 3l-3.8-3.8a2.1 2.1 0 1 1 3-3L15 6Z" />
  </BaseSvg>
);

export const TrashIcon: React.FC<IconProps> = (p) => (
  <BaseSvg {...p}>
    <path d="M3 6h18" />
    <path d="M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2" />
    <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" />
    <path d="M10 11v6M14 11v6" />
  </BaseSvg>
);

export const EditIcon: React.FC<IconProps> = (p) => (
  <BaseSvg {...p}>
    <path d="M12 20h9" />
    <path d="M16.5 3.5a2.1 2.1 0 1 1 3 3L7 19l-4 1 1-4Z" />
  </BaseSvg>
);

export const ChevronUpIcon: React.FC<IconProps> = (p) => (
  <BaseSvg {...p}>
    <path d="m18 15-6-6-6 6" />
  </BaseSvg>
);
