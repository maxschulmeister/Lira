import { useId } from "react";

/** The logo's shapes, on a 100 100 824 824 view box, and its tile's gradient from left to right. */
export const LOGO_TILE =
  "M100 396.4C100 332.81 100 301.014 106.3 274.774C126.315 191.407 191.407 126.315 274.774 106.3C301.014 100 332.81 100 396.4 100H627.6C691.19 100 722.986 100 749.226 106.3C832.594 126.315 897.685 191.407 917.7 274.774C924 301.014 924 332.81 924 396.4V627.6C924 691.19 924 722.986 917.7 749.226C897.685 832.594 832.594 897.685 749.226 917.7C722.986 924 691.19 924 627.6 924H396.4C332.81 924 301.014 924 274.774 917.7C191.407 897.685 126.315 832.594 106.3 749.226C100 722.986 100 691.19 100 627.6V396.4Z";
export const LOGO_MARK =
  "M545 782.018C534.183 783.326 523.17 784 512 784C507.979 784 503.978 783.911 500 783.738V540C500 531.163 492.837 524 484 524H240.261C240.088 520.022 240 516.021 240 512C240 500.83 240.674 489.817 241.982 479H545V782.018ZM455 778.016C439.468 774.704 424.426 770.066 410 764.227V630C410 621.163 402.837 614 394 614H259.772C253.933 599.574 249.295 584.532 245.983 569H455V778.016ZM512 240C662.221 240 784 361.779 784 512C784 635.112 702.208 739.121 590 772.65V450C590 441.163 582.837 434 574 434H251.35C284.879 321.792 388.888 240 512 240ZM365 659V740.894C332.193 719.78 304.219 691.807 283.105 659H365Z";
export const LOGO_BLUES = ["#0065FF", "#0052CC"] as const;

/** The app's logo (assets/logo). Each one names its own gradient, since two can be on a page. */
export function LiraLogo({ size }: { size: number }) {
  const tile = useId();
  return (
    <svg aria-hidden="true" width={size} height={size} viewBox="100 100 824 824" className="shrink-0">
      <linearGradient id={tile} x1="100" y1="512" x2="924" y2="512" gradientUnits="userSpaceOnUse">
        <stop stopColor={LOGO_BLUES[0]} />
        <stop offset="1" stopColor={LOGO_BLUES[1]} />
      </linearGradient>
      <path
        fill={`url(#${tile})`}
        d={LOGO_TILE}
      />
      <path
        fill="#fff"
        d={LOGO_MARK}
      />
    </svg>
  );
}
