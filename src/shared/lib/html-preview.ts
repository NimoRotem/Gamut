// The policy and shell an html fence renders in: the app's preview and the
// page the host builds for a chat render share them.

// Scripts and styles are inline; nothing is fetched, posted, or framed. The app's web font
// would need a network exception a script could leak data through, so text uses the font stack's fallbacks.
// CSP doesn't cover WebRTC, so a script can still reach a STUN host by peer connection.
function previewPolicy(scriptSource: string, allowBlobImages = false): string {
  return `default-src 'none'; script-src ${scriptSource}; style-src 'unsafe-inline'; img-src data:${allowBlobImages ? ' blob:' : ''}; font-src data:; form-action 'none'; base-uri 'none'`
}

export const HTML_PREVIEW_CSP = previewPolicy("'unsafe-inline'")

/** The document an html fence renders as: the policy and `head` come before authored markup. */
export function htmlPreviewDocument(
  source: string,
  scheme: 'light' | 'dark',
  head: string,
  { scriptNonce, allowBlobImages }: { scriptNonce?: string; allowBlobImages?: boolean } = {},
): string {
  const policy = previewPolicy(scriptNonce ? `'nonce-${scriptNonce}'` : "'unsafe-inline'", allowBlobImages)
  return (
    `<!DOCTYPE html><html data-theme="${scheme}"><head>` +
    `<meta http-equiv="Content-Security-Policy" content="${policy}">` +
    `<meta name="color-scheme" content="${scheme}">` +
    `${head}${source}`
  )
}

// Fields that take typed or picked text, as opposed to a toggle, a slider or a button.
const TEXT_FIELD =
  'input:not([type=checkbox],[type=radio],[type=range],[type=color],[type=file],[type=hidden],[type=button],[type=reset],[type=submit],[type=image]),select,textarea'
const BUTTON = 'button,input:is([type=button],[type=reset],[type=submit])'
// lucide's chevron-down, mid grey: the app draws it at half the foreground's opacity, which comes out near this grey in both themes.
const CHEVRON =
  "url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%23808080' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='m6 9 6 6 6-6'/%3E%3C/svg%3E\")"
// lucide's grip-vertical, used as a mask so it takes the muted text color.
const GRIP =
  "url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Ccircle cx='9' cy='12' r='1'/%3E%3Ccircle cx='9' cy='5' r='1'/%3E%3Ccircle cx='9' cy='19' r='1'/%3E%3Ccircle cx='15' cy='12' r='1'/%3E%3Ccircle cx='15' cy='5' r='1'/%3E%3Ccircle cx='15' cy='19' r='1'/%3E%3C/svg%3E\")"

/**
 * The app's look for form controls in an html fence: fields like Input, toggles like Checkbox, buttons like a small soft
 * Button, and a form laid out as a column of labelled fields. Every selector sits in :where(), so any rule the agent
 * writes wins over these.
 */
export function htmlPreviewControlStyle(): string {
  const radius = 'calc(32px * var(--control-radius-ratio, 0.2))'
  return (
    // A form is a column of fields; a fieldset groups some under a muted legend.
    ':where(form){display:flex;flex-direction:column;gap:12px;margin:0}' +
    ':where(form p){margin:0}' +
    ':where(fieldset){display:flex;flex-direction:column;gap:6px;min-width:0;margin:0;padding:0;border:0}' +
    ':where(legend){padding:0;margin-bottom:6px;color:hsl(var(--muted-foreground))}' +
    // A label around a field names it above the field; a label around a toggle sits beside it.
    // The label's text flows as text (a live value or a unit can sit in it), and the field drops below it.
    `:where(label:has(> :is(${TEXT_FIELD},input[type=range]))){display:block;color:hsl(var(--muted-foreground))}` +
    `:where(label > :is(${TEXT_FIELD},input[type=range])){display:block;margin-top:4px}` +
    ':where(label:has(> input:is([type=checkbox],[type=radio]))){display:flex;align-items:center;gap:8px;width:fit-content;cursor:pointer}' +
    // Fields: Input's border, radius and placeholder, at a small button's height.
    `:where(${TEXT_FIELD}){box-sizing:border-box;width:100%;height:32px;margin:0;padding:0 10px;` +
    `border:1px solid hsl(var(--input, var(--border)));border-radius:${radius};background-color:transparent;` +
    'color:hsl(var(--foreground));font:inherit;font-size:14px}' +
    ':where(input[type=number]){width:8em}' +
    ':where(input:is([type=date],[type=time],[type=datetime-local],[type=month],[type=week])){width:auto}' +
    ':where(textarea){height:auto;min-height:72px;padding:6px 10px;line-height:1.5;resize:vertical}' +
    `:where(select){appearance:none;padding-right:30px;background:${CHEVRON} no-repeat right 8px center/16px 16px}` +
    ':where(select[multiple],select[size]){height:auto;padding:4px;background-image:none}' +
    ':where(input,textarea)::placeholder{color:hsl(var(--muted-foreground));opacity:1}' +
    ':where(:is(input,select,textarea):user-invalid){border-color:hsl(var(--destructive))}' +
    // Toggles: the primary color for a check, like Checkbox.
    ':where(input:is([type=checkbox],[type=radio])){width:16px;height:16px;margin:0;flex-shrink:0;vertical-align:middle;accent-color:hsl(var(--primary))}' +
    // A slider is the effort slider's shape in the primary color, like Switch: a tinted pill that fills up to the thumb
    // (--fill, set by the frame script), with the knob sitting inside it. The fill's edge always falls under the knob.
    ':where(input[type=range]){appearance:none;width:100%;height:20px;margin:0;background:transparent;cursor:pointer}' +
    ':where(input[type=range])::-webkit-slider-runnable-track{height:20px;border-radius:10px;' +
    'background:linear-gradient(to right,hsl(var(--primary)) var(--fill, 0%),hsl(var(--primary) / 0.1) var(--fill, 0%))}' +
    ':where(input[type=range])::-webkit-slider-thumb{appearance:none;width:18px;height:18px;margin-top:1px;border-radius:50%;' +
    'background:hsl(var(--background));border:1px solid hsl(var(--border));' +
    'box-shadow:0 4px 6px -1px rgb(0 0 0 / 0.1),0 2px 4px -2px rgb(0 0 0 / 0.1)}' +
    // The agent's own buttons (Preview, Reset): a small soft Button.
    `:where(${BUTTON}){align-self:flex-start;height:32px;padding:0 12px;border:0;border-radius:${radius};background-color:hsl(var(--muted));` +
    'color:hsl(var(--foreground));font:inherit;font-size:12px;cursor:pointer}' +
    `:where(:is(${BUTTON}):hover){background-color:hsl(var(--foreground) / 0.08)}` +
    ':where(:is(input,select,textarea,button):disabled){opacity:.5;cursor:not-allowed}' +
    // A table of rows to triage: hairline rows, muted regular-weight headers.
    ':where(form table){width:100%;border-collapse:collapse}' +
    ':where(form th,form td){padding:6px 8px;text-align:left;vertical-align:middle;border-bottom:1px solid hsl(var(--border))}' +
    ':where(form th){font-weight:400;color:hsl(var(--muted-foreground))}' +
    // A list to drag into order (the frame script moves the items): numbered rows with a grip, each raised while held.
    ':where(ol[data-reorder]){position:relative;display:flex;flex-direction:column;gap:6px;margin:0;padding:0;list-style:none;counter-reset:reorder}' +
    `:where(ol[data-reorder] > li){position:relative;display:flex;align-items:center;gap:10px;min-height:36px;padding:0 10px;` +
    `border:1px solid hsl(var(--input, var(--border)));border-radius:${radius};background-color:hsl(var(--card, var(--background)));` +
    'cursor:grab;user-select:none;-webkit-user-select:none;touch-action:none;counter-increment:reorder}' +
    ':where(ol[data-reorder] > li)::before{content:counter(reorder);min-width:1.25em;color:hsl(var(--muted-foreground));font-variant-numeric:tabular-nums}' +
    `:where(ol[data-reorder] > li)::after{content:"";flex-shrink:0;width:16px;height:16px;margin-left:auto;` +
    `background-color:hsl(var(--muted-foreground));-webkit-mask:${GRIP} center/16px 16px no-repeat;mask:${GRIP} center/16px 16px no-repeat}` +
    ':where(ol[data-reorder] small){color:hsl(var(--muted-foreground));font-size:12px}' +
    ':where(ol[data-reorder] > li[data-dragging]){z-index:1;cursor:grabbing;' +
    'box-shadow:0 4px 6px -1px rgb(0 0 0 / 0.1),0 2px 4px -2px rgb(0 0 0 / 0.1)}'
  )
}

/** Base rules that size an html fence's body to its content and set its text like chat prose. */
export function htmlPreviewBodyStyle(fontFamily: string): string {
  return (
    // flow-root keeps child margins inside body, so its height is the content height.
    // Positioned, so absolute content hanging below it (tooltips, legends) counts toward its height.
    'body{display:flow-root;position:relative}' +
    // The frame's height follows its content, so viewport-sized html/body (100vh, 100%) would grow it to the cap.
    'html,body{height:auto!important;min-height:0!important}' +
    "html,body{margin:0;background:transparent;color:hsl(var(--foreground));" +
    // Same size and line height as chat prose (prose-sm).
    `font:14px/1.7142857 ${fontFamily}}` +
    // Nothing heavier than Medium, as in the rest of the app: the preview's fallback font would draw bold at 700.
    ':where(b,strong,h1,h2,h3,h4,h5,h6){font-weight:500}'
  )
}
