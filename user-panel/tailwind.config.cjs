/** @type {import('tailwindcss').Config} */
module.exports = {
  content: ['./index.html', './src/**/*.{js,jsx}'],
  theme: {
    extend: {
      fontFamily: {
        sans: ['Inter', 'ui-sans-serif', 'system-ui', '-apple-system', 'Segoe UI', 'Roboto', 'sans-serif'],
        mono: ['JetBrains Mono', 'ui-monospace', 'SFMono-Regular', 'Cascadia Mono', 'Consolas', 'monospace']
      },
      boxShadow: {
        panel: '0 1px 0 0 rgba(255,255,255,0.04) inset, 0 12px 32px -18px rgba(0,0,0,0.8)',
        glow: '0 8px 30px -10px rgba(242,193,91,0.55)'
      },
      keyframes: {
        rise: { from: { opacity: 0, transform: 'translateY(6px)' }, to: { opacity: 1, transform: 'none' } }
      },
      animation: { rise: 'rise .25s ease-out both' }
    },
    colors: {
      transparent: 'transparent',
      current: 'currentColor',
      white: '#ffffff',
      black: '#000000',
      ink: '#090c12',
      panel: '#11161f',
      raised: '#18202d', // solid, for native controls
      line: 'rgb(255 255 255 / 0.09)',
      edge: 'rgb(255 255 255 / 0.22)',
      text: '#e9eef6',
      muted: '#9aa7bd',
      faint: '#6d7a92',
      gold: '#f2c15b',
      goldlight: '#ffdc8f',
      mint: '#34d399',
      amber: '#fbbf24',
      rose: '#f87171',
      sky: '#3987e5',
      ember: '#d95926'
    }
  },
  plugins: []
}
