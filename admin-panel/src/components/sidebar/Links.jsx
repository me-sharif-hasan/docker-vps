import { NavLink } from 'react-router-dom'

export default function SidebarLinks({ routes, badges = {}, onPick }) {
  const groups = [...new Set(routes.map((r) => r.group))]
  return groups.map((group) => (
    <div key={group} className="mb-4">
      <p className="mb-1 px-3 text-[11px] font-bold uppercase tracking-widest text-gray-400 dark:text-white/30">{group}</p>
      <ul className="space-y-0.5">
        {routes.filter((r) => r.group === group).map(({ name, path, icon: Icon }) => (
          <li key={path}>
            <NavLink to={path} end={path === '/'} onClick={onPick} className={({ isActive }) => `nav-item ${isActive ? 'active' : ''}`}>
              <Icon className="h-[18px] w-[18px] shrink-0" aria-hidden="true" />
              <span className="truncate">{name}</span>
              {badges[path] > 0 && <span className="ml-auto rounded-full bg-brand-500 px-2 text-xs font-bold">{badges[path]}</span>}
            </NavLink>
          </li>
        ))}
      </ul>
    </div>
  ))
}
