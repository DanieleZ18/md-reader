import { icons, type IconName } from '../lib/icons'

export type { IconName }

export function Icon({ name, className }: { name: IconName; className?: string }) {
  return (
    <svg
      className={className ? `mdr-svg ${className}` : 'mdr-svg'}
      viewBox="0 0 16 16"
      aria-hidden="true"
    >
      <path d={icons[name]} />
    </svg>
  )
}
