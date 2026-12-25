import { useCallback, useEffect, useRef } from 'react';
import type { FlushHandler } from '../types';

export function useSaveGroup(parent: (save: FlushHandler) => () => void) {
  const handlers = useRef(new Set<FlushHandler>());
  const flush = useCallback<FlushHandler>(async (reason) => {
    for (const save of [...handlers.current]) await save(reason);
  }, []);
  const register = useCallback((save: FlushHandler) => {
    handlers.current.add(save);
    return () => {
      handlers.current.delete(save);
    };
  }, []);
  useEffect(() => parent(flush), [parent, flush]);
  return { register, flush };
}
