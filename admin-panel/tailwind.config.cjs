/** @type {import('tailwindcss').Config} */
module.exports = {
  darkMode: 'class',
  content: ['./index.html', './src/**/*.{js,jsx}'],
  theme: {
    extend: {
      fontFamily: {
        poppins: ['Poppins', 'sans-serif'],
        dm: ['DM Sans', 'sans-serif']
      },
      boxShadow: {
        '3xl': '14px 17px 40px 4px'
      }
    },
    colors: {
      transparent: 'transparent',
      current: 'currentColor',
      white: '#ffffff',
      black: '#000000',
      lightPrimary: '#F4F7FE',
      gray: {
        50: '#f8f9fa', 100: '#edf2f7', 200: '#e9ecef', 300: '#cbd5e0',
        400: '#a0aec0', 500: '#adb5bd', 600: '#a3aed0', 700: '#707eae',
        800: '#252f40', 900: '#1b2559'
      },
      navy: {
        50: '#d7deea', 100: '#b4bfd2', 200: '#8e9bb3', 300: '#6d7a92',
        400: '#4a566e', 500: '#344059', 600: '#263049', 700: '#1b2437',
        800: '#121927', 900: '#090c12'
      },
      red: { 50: '#fee2e2', 100: '#fee2e2', 500: '#f53939', 600: '#ea0606', 700: '#b91c1c' },
      green: { 50: '#dcfce7', 100: '#dcfce7', 500: '#22c55e', 600: '#17ad37', 700: '#15803d' },
      amber: { 50: '#fffbeb', 100: '#fef3c7', 500: '#f59e0b', 600: '#d97706', 700: '#b45309' },
      blue: { 50: '#eff6ff', 100: '#dbeafe', 500: '#3b82f6', 600: '#2152ff', 700: '#1d4ed8' },
      purple: { 50: '#faf5ff', 100: '#f3e8ff', 500: '#a855f7', 600: '#9333ea', 700: '#7928ca' },
      brand: {
        50: '#fff8e6', 100: '#ffeec2', 200: '#ffe29a', 300: '#ffdc8f',
        400: '#f7cd70', 500: '#f2c15b', 600: '#e0a93a', 700: '#b8841f',
        800: '#8f6516', 900: '#6b4a0f'
      },
      brandLinear: '#868CFF',
      shadow: { 500: 'rgba(112, 144, 176, 0.08)' }
    }
  },
  plugins: []
}
