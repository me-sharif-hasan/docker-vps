import { HiX } from 'react-icons/hi'
import { MdSearch } from 'react-icons/md'
import SidebarLinks from './Links'
import routes from '../../routes'

const narrow = () => window.innerWidth < 1200

export default function Sidebar({ open, onClose, onSearch, badges }) {
  return (
    <>
      {open && <div className="fixed inset-0 z-40 bg-black/50 xl:hidden" onClick={onClose} aria-hidden="true" />}
      <aside className={`glass fixed inset-y-0 left-0 z-50 flex w-64 flex-col border-r transition-transform duration-200 xl:translate-x-0 ${open ? 'translate-x-0' : 'invisible -translate-x-full xl:visible'}`}>
        <div className="flex items-center gap-3 px-4 pb-3 pt-4">
          <img src={`${import.meta.env.BASE_URL}logo.png`} alt="" className="h-10 w-10 rounded-xl" />
          <div className="leading-tight">
            <p className="font-bold text-navy-900 dark:text-white">ServerKit</p>
            <p className="text-[11px] font-bold uppercase tracking-widest text-gray-500">Admin</p>
          </div>
          <button type="button" aria-label="Close menu" className="ml-auto text-gray-500 xl:hidden" onClick={onClose}><HiX /></button>
        </div>
        <button type="button" onClick={onSearch} className="mx-3 mb-3 flex items-center gap-2 rounded-xl border border-gray-200 px-3 py-2 text-sm text-gray-500 hover:border-brand-500 dark:border-white/10 dark:bg-white/5">
          <MdSearch className="h-4 w-4" aria-hidden="true" />Search
          <kbd className="ml-auto rounded border border-gray-200 px-1.5 text-[10px] dark:border-white/15">Ctrl K</kbd>
        </button>
        <nav className="flex-1 overflow-y-auto px-3 pb-4">
          <SidebarLinks routes={routes} badges={badges} onPick={() => narrow() && onClose()} />
        </nav>
      </aside>
    </>
  )
}
