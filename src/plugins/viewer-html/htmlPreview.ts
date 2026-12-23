export function getHtmlSandbox(allowScripts: boolean): 'allow-scripts' | '' {
  return allowScripts ? 'allow-scripts' : ''
}

export function getHtmlIframeKey(tabId: string, allowScripts: boolean, reloadKey: number): string {
  return `${tabId}:${allowScripts ? 'scripts' : 'static'}:${reloadKey}`
}
