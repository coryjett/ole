// Ole: the first run's order and its progress bar. Ole's three setup screens sit together after the welcome: OpenAI,
// the MCP servers, then the calendar (moved ahead of Yogurt's other permission screens). The bar counts every screen
// this run shows. The OpenAI screen's "Use my own server instead" (OleOpenAIStep) is the same screen: one segment either way.

export type OnboardingStage = 'intro' | 'openai' | 'servers' | 'steps' | 'granola' | 'progress'

/** The calendar screen first, then the rest in Yogurt's order */
export function oleScreenOrder<T extends { id: string }>(screens: readonly T[]): T[] {
  return [...screens.filter((s) => s.id === 'calendar'), ...screens.filter((s) => s.id !== 'calendar')]
}

/** n: this screen's place, from 0; total: how many screens the bar has */
export function oleProgress(o: { stage: OnboardingStage; intro: boolean; needsOpenAI: boolean; needsServers: boolean; screens: number; i: number; granola: boolean }): { n: number; total: number } {
  const intro = o.intro ? 1 : 0
  const first = intro + (o.needsOpenAI ? 1 : 0) + (o.needsServers ? 1 : 0)
  const n = o.stage === 'intro' ? 0
    : o.stage === 'openai' ? intro
      : o.stage === 'servers' ? first - 1
        : first + (o.stage === 'granola' ? o.screens : o.i)
  return { n, total: first + o.screens + (o.granola ? 1 : 0) }
}
