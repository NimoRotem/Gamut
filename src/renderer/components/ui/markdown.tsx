import { createElement, useContext, useMemo, useState, type ReactNode } from 'react'
import ReactMarkdown, { type Components, type Options as ReactMarkdownOptions } from 'react-markdown'
import { INLINE_REMARK_PLUGINS, REMARK_PLUGINS } from '@renderer/lib/remark-plugins'
import { createMarkdownUrlTransform, hasUrlScheme, markdownUrlTransform } from '@renderer/lib/markdown-url-transform'
import { rehypePictureLayout } from '@renderer/lib/rehype-picture-layout'
import { Link, type LinkProps } from '@tanstack/react-router'
import { isAgentPageHref, settingsTabFromHref } from '@renderer/lib/in-app-link'
import { DialogContext } from '@renderer/context/dialog-context'
import { useAgentFileOpener } from '@renderer/context/agent-file-opener-context'
import { openableProps } from '@renderer/lib/openable'
import { isFolderPath } from '@shared/lib/utils/workspace-path'
import { LoadingImage } from '@renderer/components/ui/loading-image'

// The one place react-markdown is wired: plugins, link-href policy, default anchor.

// A file link keeps the file's real URL, so a middle-click or a copied link still gets the file.
function AgentFileLink({ children, href, filePath, agentSlug }: { children?: ReactNode; href: string; filePath: string; agentSlug: string }) {
  const opener = useAgentFileOpener()
  if (isFolderPath(filePath)) {
    if (!opener) return <>{children}</>
    // Inline text, not a button: a button never wraps, so text after it at the end of a line drops to its own line.
    return (
      <span {...openableProps(() => opener.openFolder(filePath, agentSlug))} className="cursor-pointer text-blue-500 hover:underline">
        {children}
      </span>
    )
  }
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className="text-blue-500 hover:underline"
      onClick={opener ? (event) => {
        // A modifier-click keeps the browser's own handling: a new tab or window gets the file.
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
        event.preventDefault()
        opener.openFile(filePath, agentSlug)
      } : undefined}
    >
      {children}
    </a>
  )
}

// A reply's picture, or a list item's thumbnail: with loading and failure states, and opening its file when it is one.
function FramedImage({ src, alt, filePath, agentSlug, thumb }: { src: string; alt?: string; filePath?: string; agentSlug?: string; thumb: boolean }) {
  const opener = useAgentFileOpener()
  const open = opener && filePath && agentSlug ? () => opener.openFile(filePath, agentSlug) : undefined
  const name = alt?.trim() || filePath?.split('/').pop() || ''
  // Keyed by source, so a replaced screenshot loads afresh instead of keeping the old one's state.
  return <LoadingImage key={src} src={src} isRef={!src.startsWith('data:')} alt={name} variant={thumb ? 'thumb' : 'reply'} onOpen={open} />
}

// target="_blank" is the only path that reaches the Electron shell opener.
export function MarkdownLink({ children, href }: { children?: ReactNode; href?: string }) {
  const openSettings = useContext(DialogContext)?.openSettings
  if (href?.startsWith('/agents/')) {
    if (!isAgentPageHref(href)) return <>{children}</>
    // Link, not AppLink: AppLink imports the router singleton, which would pull every route into Markdown.
    return (
      <Link to={href as LinkProps['to']} className="text-blue-500 hover:underline">
        {children}
      </Link>
    )
  }
  const settingsTab = settingsTabFromHref(href)
  if (settingsTab && openSettings) {
    return (
      <a
        href={href}
        className="text-blue-500 hover:underline"
        onClick={(event) => {
          event.preventDefault()
          openSettings(settingsTab)
        }}
      >
        {children}
      </a>
    )
  }
  // A path with no scheme that nothing above claimed would open a blank page of this app.
  if (!href || !(hasUrlScheme(href) || href.startsWith('//'))) return <>{children}</>
  return (
    <a href={href} target="_blank" rel="noopener noreferrer" className="text-blue-500 hover:underline">
      {children}
    </a>
  )
}

const DEFAULT_COMPONENTS: Components = {
  a: MarkdownLink,
}

export interface MarkdownProps {
  children: string
  /** Merged over the defaults. Pass a module-level reference so memoized blocks bail. */
  components?: Components
  rehypePlugins?: ReactMarkdownOptions['rehypePlugins']
  /** Exact container paths proven to belong to image blocks in tool results. */
  imageAliases?: ReadonlyMap<string, string>
  /** Opts in to this agent's files. See MarkdownImageContext. */
  agentSlug?: string
  /** Opts in to relative paths, resolved from this folder. See MarkdownImageContext. */
  folder?: string
  /** Draw images as framed pictures: capped, with loading and failure states, opening their file. */
  imageFrame?: boolean
  /** Parse inline Markdown only, so text that starts like a list, heading, quote or rule stays as written. */
  inline?: boolean
}

export function Markdown({ children, components, rehypePlugins, imageAliases, agentSlug, folder, imageFrame, inline }: MarkdownProps) {
  // The URL step records each file link and picture it makes, so they open that path without resolving it again.
  const [agentFileLinks] = useState(() => new Map<string, string>())
  // Kept apart from the aliases: new components would remount every picture and drop its loaded state.
  const merged = useMemo(() => {
    const given = components ? { ...DEFAULT_COMPONENTS, ...components } : DEFAULT_COMPONENTS
    const img: Components['img'] = ({ src, alt, node }) =>
      node?.properties.dataLayout === 'inline'
        // Sized to the text it sits in, as an emoji is.
        ? <img src={src} alt={alt} className="not-prose my-0 inline h-[1.2em] w-auto align-text-bottom" />
        : typeof src === 'string' && src
        ? <FramedImage src={src} alt={alt} filePath={agentFileLinks.get(src)} agentSlug={agentSlug} thumb={node?.properties.dataLayout === 'thumb'} />
        : <img alt={alt} />
    const base = imageFrame ? { ...given, img } : given
    if (!agentSlug) return base
    const a: Components['a'] = (props) => {
      const filePath = props.href === undefined ? undefined : agentFileLinks.get(props.href)
      // Claimed before a caller's anchor, so a caller's link handler never sees a file link.
      if (props.href !== undefined && filePath !== undefined) {
        return <AgentFileLink href={props.href} filePath={filePath} agentSlug={agentSlug}>{props.children}</AgentFileLink>
      }
      return createElement(base.a ?? MarkdownLink, props)
    }
    return { ...base, a }
  }, [components, agentSlug, imageFrame, agentFileLinks])
  const urlTransform = useMemo(() => {
    // Rebuilt for new aliases: the parse that follows records the paths afresh, so none outlives its picture.
    agentFileLinks.clear()
    if (agentSlug) return createMarkdownUrlTransform({ aliases: imageAliases, agentSlug, folder, agentFileLinks })
    return imageAliases ? createMarkdownUrlTransform({ aliases: imageAliases }) : markdownUrlTransform
  }, [imageAliases, agentSlug, folder, agentFileLinks])
  return (
    <ReactMarkdown remarkPlugins={inline ? INLINE_REMARK_PLUGINS : REMARK_PLUGINS} rehypePlugins={imageFrame ? [rehypePictureLayout, ...(rehypePlugins ?? [])] : rehypePlugins} components={merged} urlTransform={urlTransform}>
      {children}
    </ReactMarkdown>
  )
}
