import { useCallback, useState } from 'react';

export interface PaginationState {
  page: number;
  pageSize: number;
  setPage: (page: number) => void;
  /** Back to page 1 (any filter/selector change). */
  resetPage: () => void;
  /** Change the page size and return to page 1. */
  changePageSize: (size: number) => void;
}

/**
 * Pagination state shared by the sessions list: a page number plus a page
 * size, with the invariant that changing the size restarts from page 1.
 */
export function usePagination(initialPageSize = 20): PaginationState {
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(initialPageSize);

  const resetPage = useCallback(() => setPage(1), []);
  const changePageSize = useCallback((size: number) => {
    setPageSize(size);
    setPage(1);
  }, []);

  return { page, pageSize, setPage, resetPage, changePageSize };
}
