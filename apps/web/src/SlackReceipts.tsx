import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { useInfiniteQuery } from "@tanstack/react-query";
import { api } from "./api.js";
import { Drawer } from "./Drawer.js";

interface SlackConnection {
  id: string;
  displayName: string;
}

interface SlackPost {
  id: string;
  channel: string;
  threadId: string | null;
  attemptedAt: string;
}

interface SlackPostPage {
  posts: SlackPost[];
  nextAfter: string | null;
}

const messageTimestamp = /^[0-9]{1,20}\.[0-9]{1,12}$/;

function messageIdFromInput(input: string, post: SlackPost): string | undefined {
  const value = input.trim();
  if (messageTimestamp.test(value)) return value;
  let link: URL;
  try { link = new URL(value); }
  catch { return undefined; }
  if (link.protocol !== "https:" || !link.hostname.endsWith(".slack.com") || link.username || link.password || link.port) return undefined;
  const path = /^\/archives\/([A-Z0-9]+)\/p([0-9]{1,20})([0-9]{6})\/?$/.exec(link.pathname);
  const threadId = link.searchParams.get("thread_ts");
  if (!path || path[1] !== post.channel || (post.threadId && threadId && threadId !== post.threadId)) return undefined;
  return `${path[2]}.${path[3]}`;
}

function PostDetails({ post }: { post: SlackPost }): React.JSX.Element {
  return <><strong>频道 {post.channel}</strong><p>{post.threadId ? `线程 ${post.threadId} · ` : ""}<time dateTime={post.attemptedAt}>{new Date(post.attemptedAt).toLocaleString()}</time></p></>;
}

function ReceiptDialog({ post, endpoint, close, recorded }: {
  post: SlackPost; endpoint: string; close: () => void; recorded: () => void;
}): React.JSX.Element {
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const helpId = useId();

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy) return;
    const messageId = messageIdFromInput(input, post);
    if (!messageId) {
      setError("请填写原频道的 Slack 消息链接或消息时间戳。");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const result = await api<{ state: "recorded" | "already-recorded" | "unconfirmed" }>(
        `${endpoint}/${encodeURIComponent(post.id)}/reconcile`,
        { method: "POST", body: JSON.stringify({ messageId }) },
      );
      if (result.state === "recorded" || result.state === "already-recorded") recorded();
      else setError("未确认送达。请检查原消息链接和连接器的频道读取权限。");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Slack 核对失败。请重试。");
    } finally {
      setBusy(false);
    }
  }

  return <Drawer title="核对 Slack 送达" variant="modal" onClose={() => { if (!busy) close(); }}>
    <div><PostDetails post={post} /></div>
    <form onSubmit={event => void submit(event)}>
      <label className="field-stack">Slack 消息链接或时间戳
        <input value={input} onChange={event => setInput(event.currentTarget.value)} type="text"
          aria-describedby={helpId} disabled={busy} autoComplete="off" spellCheck={false} required />
      </label>
      <p id={helpId}>从原线程复制已发出消息的链接。核对只读取 Slack，匹配后会保存回执。</p>
      {error && <p role="alert">{error}</p>}
      <div className="secure-actions"><button type="submit" className="primary" disabled={busy}>{busy ? "正在核对…" : "核对并记录回执"}</button></div>
    </form>
  </Drawer>;
}

function ReceiptList({ connector }: { connector: SlackConnection }): React.JSX.Element {
  const endpoint = `/api/connectors/${encodeURIComponent(connector.id)}/slack-posts`;
  const queue = useInfiniteQuery({
    queryKey: ["slack-post-reconciliation", connector.id],
    queryFn: ({ pageParam }) => api<SlackPostPage>(`${endpoint}${pageParam ? `?after=${encodeURIComponent(pageParam)}` : ""}`),
    initialPageParam: "",
    getNextPageParam: page => page.nextAfter ?? undefined,
    retry: false,
  });
  const [selected, setSelected] = useState<SlackPost>();
  const [recorded, setRecorded] = useState(false);
  const confirmation = useRef<HTMLParagraphElement>(null);
  useEffect(() => { if (recorded) confirmation.current?.focus(); }, [recorded]);
  const posts = queue.data?.pages.flatMap(page => page.posts) ?? [];

  return <>
    {recorded && <p ref={confirmation} tabIndex={-1} className="panel-content" role="status">已确认 Slack 送达。相关失败记录可从失败队列重试。</p>}
    {queue.isLoading ? <p className="panel-content" role="status">正在读取 Slack 待核对记录…</p> : null}
    {queue.isError && <div className="panel-content"><p role="alert">Slack 待核对记录读取失败。</p><button onClick={() => void queue.refetch()}>重新读取 Slack 记录</button></div>}
    {!queue.isLoading && !queue.isError && posts.length === 0 && <p className="panel-content">暂无待核对的 Slack 消息。</p>}
    {posts.map(post => <article className="mini-row" key={post.id}>
      <div><PostDetails post={post} /></div>
      <button onClick={() => { setRecorded(false); setSelected(post); }}>核对送达</button>
    </article>)}
    {queue.hasNextPage && <div className="panel-content"><button disabled={queue.isFetchingNextPage} onClick={() => void queue.fetchNextPage()}>加载更多</button></div>}
    {selected && <ReceiptDialog post={selected} endpoint={endpoint} close={() => setSelected(undefined)} recorded={() => {
      setRecorded(true);
      setSelected(undefined);
      void queue.refetch();
    }} />}
  </>;
}

export function SlackReceipts({ connectors }: { connectors: SlackConnection[] }): React.JSX.Element | null {
  const [selected, setSelected] = useState("");
  const connector = connectors.find(entry => entry.id === selected) ?? connectors[0];
  if (!connector) return null;
  return <section className="panel flush-panel">
    <header className="panel-heading">
      <h2>Slack 待核对消息</h2>
      {connectors.length > 1 && <select aria-label="Slack 连接" value={connector.id} onChange={event => setSelected(event.currentTarget.value)}>
        {connectors.map(entry => <option key={entry.id} value={entry.id}>{entry.displayName}</option>)}
      </select>}
    </header>
    <ReceiptList key={connector.id} connector={connector} />
  </section>;
}
