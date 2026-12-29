import type { RsiLevel } from '../../api/client'

interface SparklineProps {
  points: Array<{ t: string; v: number; level?: RsiLevel }>
  color?: string
}

/** 纯 SVG 7 天 sparkline：调用方保证 points.length >= 2 才渲染 */
export function Sparkline({ points, color = '#d97706' }: SparklineProps) {
  if (points.length < 2) return null
  const w = 180
  const h = 36
  const pad = 3
  const values = points.map(p => p.v)
  const min = Math.min(...values)
  const max = Math.max(...values)
  const span = max - min
  const coords = points.map((p, i) => {
    const x = pad + (i * (w - pad * 2)) / Math.max(1, points.length - 1)
    const y = span === 0 ? h / 2 : h - pad - ((p.v - min) / span) * (h - pad * 2)
    return `${x.toFixed(1)},${y.toFixed(1)}`
  })
  const first = points[0].t.slice(0, 10)
  const last = points[points.length - 1].t.slice(0, 10)
  return (
    <svg width={w} height={h} viewBox={`0 0 ${w} ${h}`} role="img" aria-label={`趋势 sparkline，${first} 至 ${last}，${points.length} 个点`}>
      <polyline fill="none" stroke={color} strokeWidth="1.8" strokeLinejoin="round" points={coords.join(' ')} />
      {points.map((p, i) => {
        const [cx, cy] = coords[i].split(',')
        return <circle key={`${p.t}-${i}`} cx={cx} cy={cy} r={i === points.length - 1 ? 2.8 : 1.8} fill={color} />
      })}
    </svg>
  )
}
