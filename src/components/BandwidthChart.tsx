import React from "react";

interface Props {
  samples: number[]; // bytes per second history
  currentBps: number;
}

function formatRate(bps: number): string {
  if (bps <= 0) return "0 Ko/s";
  const units = ["o/s", "Ko/s", "Mo/s", "Go/s"];
  let val = bps;
  let i = 0;
  while (val >= 1024 && i < units.length - 1) {
    val /= 1024;
    i++;
  }
  return `${val.toFixed(i <= 1 ? 0 : 2)} ${units[i]}`;
}

export const BandwidthChart: React.FC<Props> = ({ samples, currentBps }) => {
  const width = 600;
  const height = 56;
  const maxVal = Math.max(1024, ...samples);

  const pts = samples.map((val, idx) => {
    const x =
      samples.length <= 1 ? width : (idx / (samples.length - 1)) * width;
    const y = height - 4 - (val / maxVal) * (height - 10);
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  });

  const linePath = pts.length > 0 ? `M ${pts.join(" L ")}` : `M 0,${height}`;
  const areaPath =
    pts.length > 0
      ? `${linePath} L ${width},${height} L 0,${height} Z`
      : `M 0,${height} L ${width},${height} Z`;

  return (
    <div className="bandwidth-panel">
      <div className="bandwidth-meta">
        <span className="bandwidth-title">Débit global en temps réel</span>
        <span className="bandwidth-value">{formatRate(currentBps)}</span>
      </div>
      <svg
        viewBox={`0 0 ${width} ${height}`}
        preserveAspectRatio="none"
        className="bandwidth-svg"
      >
        <defs>
          <linearGradient id="opendmSpeedGrad" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="var(--accent)" stopOpacity="0.30" />
            <stop offset="100%" stopColor="var(--accent)" stopOpacity="0" />
          </linearGradient>
        </defs>
        <path d={areaPath} fill="url(#opendmSpeedGrad)" />
        <path
          d={linePath}
          fill="none"
          stroke="var(--accent)"
          strokeWidth="2"
          vectorEffect="non-scaling-stroke"
        />
      </svg>
    </div>
  );
};
