import React from 'react';
import type { JSX } from 'react';
import clsx from 'clsx';
import Link from '@docusaurus/Link';
import { translate } from '@docusaurus/Translate';
import type { Props } from '@theme/DocPaginator';

export default function DocPaginator(props: Props): JSX.Element | null {
  const { className, previous, next } = props;

  if (!previous && !next) {
    return null;
  }

  return (
    <nav
      className={clsx('omd-pager', className)}
      aria-label={translate({
        id: 'theme.docs.paginator.navAriaLabel',
        message: 'Docs pages',
        description: 'The ARIA label for the docs pagination',
      })}
    >
      {previous ? (
        <Link to={previous.permalink} className="omd-pager__link omd-pager__link--prev">
          Previous: {previous.title}
        </Link>
      ) : (
        <span />
      )}
      {next ? (
        <Link to={next.permalink} className="omd-pager__link omd-pager__link--next">
          Next: {next.title}
        </Link>
      ) : null}
    </nav>
  );
}
