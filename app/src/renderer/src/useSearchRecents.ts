import { useEffect, useState } from 'react'
import type { SearchResult } from '../../shared/types'

/** Prepare the palette while the workspace starts; retain its empty query between opens. */
export function useSearchRecents(folder?: string) {
  const [recent, setRecent] = useState<{ folder?: string; list: SearchResult[] }>()
  useEffect(() => {
    let seq = 0
    const load = () => {
      const mine = ++seq
      void window.yogurt.search.query('', folder).then(list => {
        if (mine === seq) setRecent({ folder, list })
      }, () => { if (mine === seq) setRecent(undefined) })
    }
    load()
    const offMeetings = window.yogurt.meetings.onChange(load)
    const offFolders = window.yogurt.folders.onChange(load)
    return () => { seq++; offMeetings(); offFolders() }
  }, [folder])
  return recent?.folder === folder ? recent?.list : undefined
}
