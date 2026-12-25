/** The app's logo: the logo kit's small mark (assets/logo/svg/small-on-*.svg, pixel-snapped for under 48px) in the theme's ink and accent. */
export function LogoMark({ className }: { className: string }) {
  return (
    <svg aria-hidden viewBox="0 0 16 16" className={className}>
      <path d="M1.292 6A7 7 0 1 1 10 14.708V6.4A0.4 0.4 0 0 0 9.6 6Z" fill="var(--logo-ink)" />
      <path d="M1.072 7H9V14.928A7 7 0 0 1 8 15V8.4A0.4 0.4 0 0 0 7.6 8H1A7 7 0 0 1 1.072 7ZM1.072 9H7V14.928A7 7 0 0 1 6 14.708V10.4A0.4 0.4 0 0 0 5.6 10H1.292A7 7 0 0 1 1.072 9ZM1.675 11H5V14.325A7 7 0 0 1 1.675 11Z" fill="var(--logo-accent)" />
    </svg>
  );
}
