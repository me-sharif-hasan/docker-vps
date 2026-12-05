export default function Card({ extra = '', children, ...rest }) {
  return (
    <div className={`card ${extra}`} {...rest}>
      {children}
    </div>
  )
}
