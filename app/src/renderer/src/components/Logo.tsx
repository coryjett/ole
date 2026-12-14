import markFull from '../assets/ole-mark-full.svg'
import markSmall from '../assets/ole-mark-small.svg'
import tile from '../../../../build/icons/128x128.png'

/** The paired mark has two cuts: the small one (heavier stem, bigger spark) reads at 32 px and below, the full art above. */
export const markFor = (size: number) => size <= 32 ? markSmall : markFull

/** The Ole mark. */
export function Logo({ size = 28, className = '' }: { size?: number; className?: string }) {
  return <img data-testid="logo" src={markFor(size)} alt="¡ole!" width={size} height={size} className={`shrink-0 ${className}`} draggable={false} />
}

/** The mark with the name next to it, as on the website. Sized by its height. */
export function Wordmark({ height = 32 }: { height?: number }) {
  return (
    <span data-testid="wordmark" role="img" aria-label="¡ole!" className="inline-flex shrink-0 items-center" style={{ height, gap: height * 0.3 }}>
      <img src={markFor(height)} alt="" width={height} height={height} draggable={false} />
      <span className="text-ink" aria-hidden="true" style={{ fontSize: height * 0.82, fontWeight: 700, letterSpacing: '-0.02em', lineHeight: 1 }}>¡ole!</span>
    </span>
  )
}

/** The app tile used by the call prompt and its onboarding illustration. */
export function AppIcon({ className }: { className: string }) {
  return <picture className={className}>
    <source media="(prefers-color-scheme: dark)" srcSet="./prompt-icon-dark.png" />
    <img src={tile} alt="" className="size-full" />
  </picture>
}
