/** Inert factory content for row placement and label tests; menu gestures belong to ui-context-menu. */
import type { ContextMenuButtonProps } from '@deepseek-ai/dsh-client-ui-context-menu/client'

/** Factory placeholder retaining only the caller's accessible label. */
export const renderMenuButton = (_name: string, owner: object) => {
  const { label } = owner as ContextMenuButtonProps
  return <button type="button" aria-label={label} />
}
