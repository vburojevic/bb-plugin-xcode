import { experimental_Icon as HostIcon } from "@get-bb/plugin-sdk/app";
import { cn } from "../../lib/utils";

type LocalSvgElement =
  | readonly ["path", { d: string; stroke?: string; strokeLinecap?: "round" | "butt" | "square"; strokeLinejoin?: "round" | "miter" | "bevel"; strokeWidth?: string }]
  | readonly ["circle", { cx: string; cy: string; r: string; stroke?: string; strokeWidth?: string }];

/**
 * The handful of glyphs bb 0.50's host icon registry does not ship (device
 * family glyphs plus two status circles and the recording icon). Every other
 * icon delegates to the host-shimmed `experimental_Icon` so the plugin bundles
 * zero icon-pack dependency.
 */
const LOCAL_ICONS = {
  CircleDashed: [
    [
      "path",
      {
        d: "M14 2.20004C13.3538 2.06886 12.6849 2 12 2C11.3151 2 10.6462 2.06886 10 2.20004M21.8 10C21.9311 10.6462 22 11.3151 22 12C22 12.6849 21.9311 13.3538 21.8 14M14 21.8C13.3538 21.9311 12.6849 22 12 22C11.3151 22 10.6462 21.9311 10 21.8M2.20004 14C2.06886 13.3538 2 12.6849 2 12C2 11.3151 2.06886 10.6462 2.20004 10M17.5 3.64702C18.6332 4.39469 19.6053 5.36678 20.353 6.5M20.353 17.5C19.6053 18.6332 18.6332 19.6053 17.5 20.353M6.5 20.353C5.36678 19.6053 4.39469 18.6332 3.64702 17.5M3.64702 6.5C4.39469 5.36678 5.36678 4.39469 6.5 3.64702",
        stroke: "currentColor",
        strokeLinecap: "round",
        strokeLinejoin: "round",
        strokeWidth: "1.5",
      },
    ],
  ],
  CircleMinus: [
    ["path", { d: "M16 12H8", stroke: "currentColor", strokeLinecap: "round", strokeLinejoin: "round", strokeWidth: "1.5" }],
    ["circle", { cx: "12", cy: "12", r: "10", stroke: "currentColor", strokeWidth: "1.5" }],
  ],
  SmartWatch: [
    ["circle", { cx: "12", cy: "12", r: "6", stroke: "currentColor", strokeWidth: "1.5" }],
    [
      "path",
      {
        d: "M8 7.5C8 7.5 8.89734 5.92822 9.06196 4.01957C9.13851 3.13198 9.17678 2.68819 9.42636 2.43221C9.67594 2.17623 9.97701 2.14256 10.5792 2.07523C10.9774 2.03069 11.451 2 12 2C12.549 2 13.0226 2.03069 13.4208 2.07523C14.023 2.14256 14.3241 2.17623 14.5736 2.43221C14.8232 2.68819 14.8615 3.13198 14.938 4.01957C15.1027 5.92822 16 7.5 16 7.5",
        stroke: "currentColor",
        strokeLinecap: "round",
        strokeLinejoin: "round",
        strokeWidth: "1.5",
      },
    ],
    [
      "path",
      {
        d: "M16 16.5C16 16.5 15.1027 18.0718 14.938 19.9804C14.8615 20.868 14.8232 21.3118 14.5736 21.5678C14.3241 21.8238 14.023 21.8574 13.4208 21.9248C13.0226 21.9693 12.549 22 12 22C11.451 22 10.9774 21.9693 10.5792 21.9248C9.97701 21.8574 9.67594 21.8238 9.42636 21.5678C9.17678 21.3118 9.13851 20.868 9.06196 19.9804C8.89734 18.0718 8 16.5 8 16.5",
        stroke: "currentColor",
        strokeLinecap: "round",
        strokeLinejoin: "round",
        strokeWidth: "1.5",
      },
    ],
  ],
  Tablet: [
    [
      "path",
      {
        d: "M14.5 2H9.5C6.67157 2 5.25736 2 4.37868 2.87868C3.5 3.75736 3.5 5.17157 3.5 8V16C3.5 18.8284 3.5 20.2426 4.37868 21.1213C5.25736 22 6.67157 22 9.5 22H14.5C17.3284 22 18.7426 22 19.6213 21.1213C20.5 20.2426 20.5 18.8284 20.5 16V8C20.5 5.17157 20.5 3.75736 19.6213 2.87868C18.7426 2 17.3284 2 14.5 2Z",
        stroke: "currentColor",
        strokeLinecap: "round",
        strokeWidth: "1.5",
      },
    ],
    [
      "path",
      {
        d: "M12.125 19H12M12.25 19C12.25 19.1381 12.1381 19.25 12 19.25C11.8619 19.25 11.75 19.1381 11.75 19C11.75 18.8619 11.8619 18.75 12 18.75C12.1381 18.75 12.25 18.8619 12.25 19Z",
        stroke: "currentColor",
        strokeLinecap: "round",
        strokeLinejoin: "round",
        strokeWidth: "1.5",
      },
    ],
  ],
  Tv: [
    [
      "path",
      {
        d: "M2 14C2 10.2288 2 8.34315 3.17157 7.17157C4.34315 6 6.22876 6 10 6H14C17.7712 6 19.6569 6 20.8284 7.17157C22 8.34315 22 10.2288 22 14C22 17.7712 22 19.6569 20.8284 20.8284C19.6569 22 17.7712 22 14 22H10C6.22876 22 4.34315 22 3.17157 20.8284C2 19.6569 2 17.7712 2 14Z",
        stroke: "currentColor",
        strokeLinecap: "round",
        strokeWidth: "1.5",
      },
    ],
    ["path", { d: "M9 3L12 6L16 2", stroke: "currentColor", strokeLinecap: "round", strokeLinejoin: "round", strokeWidth: "1.5" }],
  ],
  VisionPro: [
    [
      "path",
      {
        d: "M6.5 17.5C4 17.5 1.99974 16 2 12.5C2.00029 8.5 5.00001 6.5 12 6.5C19 6.5 21.9997 8.5 22 12.5C22.0003 16 20 17.5 17.5 17.5C15 17.5 13.5 15 12 15C10.5 15 9 17.5 6.5 17.5Z",
        stroke: "currentColor",
        strokeLinecap: "round",
        strokeWidth: "1.5",
      },
    ],
  ],
  Video: [
    [
      "path",
      {
        d: "M2 11C2 7.70017 2 6.05025 3.02513 5.02513C4.05025 4 5.70017 4 9 4H10C13.2998 4 14.9497 4 15.9749 5.02513C17 6.05025 17 7.70017 17 11V13C17 16.2998 17 17.9497 15.9749 18.9749C14.9497 20 13.2998 20 10 20H9C5.70017 20 4.05025 20 3.02513 18.9749C2 17.9497 2 16.2998 2 13V11Z",
        stroke: "currentColor",
        strokeWidth: "1.5",
      },
    ],
    [
      "path",
      {
        d: "M17 8.90585L17.1259 8.80196C19.2417 7.05623 20.2996 6.18336 21.1498 6.60482C22 7.02628 22 8.42355 22 11.2181V12.7819C22 15.5765 22 16.9737 21.1498 17.3952C20.2996 17.8166 19.2417 16.9438 17.1259 15.198L17 15.0941",
        stroke: "currentColor",
        strokeLinecap: "round",
        strokeWidth: "1.5",
      },
    ],
    ["circle", { cx: "11.5", cy: "9.5", r: "1.5", stroke: "currentColor", strokeWidth: "1.5" }],
  ],
} as const satisfies Record<string, readonly LocalSvgElement[]>;

type LocalIconName = keyof typeof LOCAL_ICONS;

export type HostIconName =
  | "AlertCircle"
  | "AlertTriangle"
  | "ArrowReloadHorizontal"
  | "ChartColumn"
  | "Check"
  | "ChevronDown"
  | "ChevronLeft"
  | "ChevronRight"
  | "ChevronUp"
  | "Circle"
  | "CircleCheck"
  | "CircleQuestion"
  | "CircleX"
  | "Copy"
  | "Edit"
  | "ExternalLink"
  | "Eye"
  | "File"
  | "GridView"
  | "Info"
  | "Laptop"
  | "Layers"
  | "ListTodo"
  | "ListView"
  | "Loading"
  | "MoreHorizontal"
  | "Play"
  | "RotateCcw"
  | "Search"
  | "Settings"
  | "Smartphone"
  | "Square"
  | "Toolbox"
  | "X";

export type IconName = HostIconName | LocalIconName;

export interface IconProps {
  name: IconName;
  className?: string;
  "aria-hidden"?: boolean | "true" | "false";
  "aria-label"?: string;
  "data-icon"?: string;
}

function isLocalIcon(name: IconName): name is LocalIconName {
  return name in LOCAL_ICONS;
}

export function Icon({
  name,
  className,
  "aria-hidden": ariaHidden,
  "aria-label": ariaLabel,
  "data-icon": dataIcon,
}: IconProps) {
  if (isLocalIcon(name)) {
    const shapes = LOCAL_ICONS[name];
    return (
      <svg
        viewBox="0 0 24 24"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
        className={cn("size-4", className)}
        aria-hidden={ariaHidden ?? (ariaLabel ? undefined : true)}
        aria-label={ariaLabel}
        data-icon={dataIcon ?? name}
      >
        {shapes.map(([tag, props], index) =>
          tag === "circle" ? (
            <circle key={index} {...props} />
          ) : (
            <path key={index} {...props} />
          ),
        )}
      </svg>
    );
  }
  return (
    <HostIcon
      name={name}
      className={cn(className)}
      aria-hidden={ariaHidden}
      aria-label={ariaLabel}
    />
  );
}
