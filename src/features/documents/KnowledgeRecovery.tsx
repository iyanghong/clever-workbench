import { Button } from 'antd';
import { useEffect, useState } from 'react';
import type { Route } from '../../app/modules';

export function KnowledgeRecovery({ navigate }: { navigate: (route: Route) => void }) {
  const [info, setInfo] = useState<Awaited<ReturnType<typeof window.desktop.knowledge.unbound>>>();
  useEffect(() => {
    let active = true,
      request = 0;
    function refresh() {
      const current = ++request;
      void window.desktop.knowledge
        .unbound()
        .then((result) => {
          if (active && current === request) setInfo(result);
        })
        .catch(() => {});
    }
    refresh();
    const unsubscribe = window.desktop.knowledge.onChanged(refresh);
    return () => {
      active = false;
      unsubscribe();
    };
  }, []);
  if (!info || (!info.legacy && !info.spaces.length)) return null;
  const first = info.spaces[0];
  return (
    <aside className="knowledge-recovery" aria-label="知识库恢复提示">
      {info.legacy ? (
        <>
          <span>有 {info.legacy} 份历史文档待迁出，原有正文和附件已保留。</span>
          <Button size="small" onClick={() => navigate({ module: 'documents' })}>
            迁出历史文档
          </Button>
        </>
      ) : (
        <>
          <span>
            「{first.name}」{info.spaces.length > 1 ? '等 ' + info.spaces.length + ' 个空间' : ''}
            未连接。请先同步原文件，再选择对应目录。
          </span>
          <Button size="small" onClick={() => navigate({ module: 'documents', spaceId: first.id })}>
            重新绑定本地目录
          </Button>
        </>
      )}
    </aside>
  );
}
