import { useMemo } from 'react';
import {
  ArcElement,
  BarElement,
  CategoryScale,
  Chart as ChartJS,
  Filler,
  Legend,
  LinearScale,
  LineElement,
  PointElement,
  Tooltip,
} from 'chart.js';
import { Bar, Doughnut, Line } from 'react-chartjs-2';
import { useApp } from '../context/AppContext';

ChartJS.register(
  CategoryScale,
  LinearScale,
  PointElement,
  LineElement,
  BarElement,
  ArcElement,
  Tooltip,
  Legend,
  Filler
);

function useChartColors() {
  const { theme } = useApp();
  return useMemo(() => {
    const style = getComputedStyle(document.documentElement);
    const ink = style.getPropertyValue('--ink').trim() || (theme === 'dark' ? '#F1F4F1' : '#1C1C18');
    const muted = style.getPropertyValue('--muted').trim() || (theme === 'dark' ? '#C2D0C7' : '#3E4640');
    const border = style.getPropertyValue('--border').trim() || (theme === 'dark' ? '#2B3F36' : '#DDD7CB');
    const primary = theme === 'dark' ? '#38B884' : '#012D1D';
    const accent = theme === 'dark' ? '#F29559' : '#D96B27';
    return { ink, muted, border, primary, accent, theme };
  }, [theme]);
}

function makeAxisOptions(colors, showLegend = true) {
  return {
    responsive: true,
    maintainAspectRatio: false,
    plugins: {
      legend: {
        display: showLegend,
        labels: {
          color: colors.ink,
          font: { size: 12, weight: '600' },
        },
      },
      tooltip: {
        backgroundColor: colors.theme === 'dark' ? '#0B120F' : '#012D1D',
        titleColor: '#FDF9F2',
        bodyColor: '#FDF9F2',
      },
    },
    scales: {
      x: {
        ticks: { color: colors.ink, font: { size: 11, weight: '500' } },
        grid: { color: colors.border },
      },
      y: {
        beginAtZero: true,
        ticks: { color: colors.ink, font: { size: 11, weight: '500' } },
        grid: { color: colors.border },
      },
    },
  };
}

export function ThemedLineChart({ labels, datasets }) {
  const colors = useChartColors();
  const options = useMemo(() => makeAxisOptions(colors, datasets.length > 1), [colors, datasets.length]);
  return (
    <div className="sr-chart-box">
      <Line key={colors.theme} data={{ labels, datasets }} options={options} />
    </div>
  );
}

export function ThemedBarChart({ labels, datasets, horizontal = false }) {
  const colors = useChartColors();
  const options = useMemo(() => {
    const base = makeAxisOptions(colors, datasets.length > 1);
    if (horizontal) base.indexAxis = 'y';
    return base;
  }, [colors, datasets.length, horizontal]);
  return (
    <div className="sr-chart-box">
      <Bar key={colors.theme} data={{ labels, datasets }} options={options} />
    </div>
  );
}

export function ThemedDoughnutChart({ labels, values, colorsPalette }) {
  const colors = useChartColors();
  const options = useMemo(() => ({
    responsive: true,
    maintainAspectRatio: false,
    plugins: {
      legend: {
        position: 'bottom',
        labels: {
          color: colors.ink,
          font: { size: 12, weight: '600' },
          padding: 12,
        },
      },
      tooltip: {
        backgroundColor: colors.theme === 'dark' ? '#0B120F' : '#012D1D',
        titleColor: '#FDF9F2',
        bodyColor: '#FDF9F2',
      },
    },
  }), [colors]);

  const data = {
    labels,
    datasets: [
      {
        data: values,
        backgroundColor: colorsPalette || ['#012D1D', '#D96B27', '#2D9D6F', '#B45309', '#475569', '#991B1B', '#0F766E', '#6D28D9', '#CA8A04'],
        borderColor: colors.theme === 'dark' ? '#151F1B' : '#FFFFFF',
        borderWidth: 2,
      },
    ],
  };

  return (
    <div className="sr-chart-box">
      <Doughnut key={colors.theme} data={data} options={options} />
    </div>
  );
}
