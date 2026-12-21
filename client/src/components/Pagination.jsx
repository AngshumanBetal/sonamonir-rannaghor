import { useApp } from '../context/AppContext';

export default function Pagination({ page, pageSize, totalItems, onPageChange }) {
  const { t } = useApp();
  const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));
  if (totalItems <= pageSize) return null;

  const start = (page - 1) * pageSize + 1;
  const end = Math.min(totalItems, page * pageSize);

  return (
    <div className="sr-pagination">
      <span>
        {t('showing_rows')} <strong>{start}–{end}</strong> {t('of')} <strong>{totalItems}</strong>
      </span>
      <div className="sr-pagination-btns">
        <button
          type="button"
          className="sr-btn sr-btn-outline sr-btn-sm"
          disabled={page <= 1}
          onClick={() => onPageChange(page - 1)}
        >
          {t('prev')}
        </button>
        <span style={{ padding: '0 6px', fontWeight: 600 }}>
          {page} / {totalPages}
        </span>
        <button
          type="button"
          className="sr-btn sr-btn-outline sr-btn-sm"
          disabled={page >= totalPages}
          onClick={() => onPageChange(page + 1)}
        >
          {t('next')}
        </button>
      </div>
    </div>
  );
}
