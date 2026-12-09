import { useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";
import { orpc } from "@/lib/orpc";

/** Returns an `onUploaded` callback that invalidates `files.*`, so the table and avatar refresh without useEffect loops. */
export function useRefreshFiles(): () => void {
  const queryClient = useQueryClient();
  return useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: orpc.files.key() });
  }, [queryClient]);
}
