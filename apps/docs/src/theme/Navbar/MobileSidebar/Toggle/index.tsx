import React from 'react';
import type { JSX } from 'react';
import { useNavbarMobileSidebar } from '@docusaurus/theme-common/internal';
import { translate } from '@docusaurus/Translate';

export default function MobileSidebarToggle(): JSX.Element {
  const { toggle, shown } = useNavbarMobileSidebar();

  return (
    <button
      onClick={toggle}
      aria-label={translate({
        id: 'theme.docs.sidebar.toggleSidebarButtonAriaLabel',
        message: 'Toggle documentation topics',
        description: 'The ARIA label for mobile documentation topics button',
      })}
      aria-expanded={shown}
      className="navbar__toggle clean-btn omd-topics-toggle"
      type="button"
    >
      Topics
    </button>
  );
}
