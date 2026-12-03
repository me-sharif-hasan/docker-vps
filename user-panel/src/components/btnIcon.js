import {
  MdDeleteOutline, MdBlock, MdPlayArrow, MdStop, MdRestartAlt, MdBackup, MdVerified, MdAdd,
  MdCheck, MdSearch, MdDownload, MdSend, MdOpenInNew, MdClose, MdArrowBack, MdLockOpen, MdPause, MdDoneAll
} from 'react-icons/md'

// Picks an icon from a short button label so every button gets one without
// each view having to import and choose its own. First match wins, so the
// "un-" forms come before the words they contain. Returns null for labels
// with no obvious icon (the button then shows text only).
const RULES = [
  [/unsuspend|resume|\bstart\b|turn on/i, MdPlayArrow],
  [/unblock/i, MdLockOpen],
  [/restart|restore|reinstall/i, MdRestartAlt],
  [/turn off|\bstop\b/i, MdStop],
  [/suspend/i, MdPause],
  [/delete|destroy|remove|end lab|take down/i, MdDeleteOutline],
  [/revoke|block|deny/i, MdBlock],
  [/back up/i, MdBackup],
  [/verify/i, MdVerified],
  [/mark all/i, MdDoneAll],
  [/\badd\b|grant|create|set up/i, MdAdd],
  [/approve|resolve|confirm|save|apply/i, MdCheck],
  [/search|filter/i, MdSearch],
  [/download/i, MdDownload],
  [/send|reply/i, MdSend],
  [/\bopen\b/i, MdOpenInNew],
  [/\bback\b/i, MdArrowBack],
  [/close|cancel/i, MdClose]
]

export function btnIcon (label) {
  if (typeof label !== 'string') return null
  const hit = RULES.find(([re]) => re.test(label))
  return hit ? hit[1] : null
}
