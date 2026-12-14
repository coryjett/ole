type CalendarIdentity = { id: string; aliases?: string[] }

export const eventIds = (event: CalendarIdentity): string[] => [event.id, ...(event.aliases ?? [])]
export const matchesEvent = (event: CalendarIdentity, id: string | null): boolean => !!id && eventIds(event).includes(id)
