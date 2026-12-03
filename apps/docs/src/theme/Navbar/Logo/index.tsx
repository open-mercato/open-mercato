import React from 'react';
import type { JSX } from 'react';
import Link from '@docusaurus/Link';
import useBaseUrl from '@docusaurus/useBaseUrl';

export default function NavbarLogo(): JSX.Element {
  const darkLogoSrc = useBaseUrl('/img/docs/open-mercato-logo-dark.svg');
  const lightLogoSrc = useBaseUrl('/img/docs/open-mercato-logo-light.svg');

  return (
    <div className="omd-navbar-brand">
      <a
        href="https://www.openmercato.com"
        aria-label="Open Mercato homepage"
        className="omd-navbar-home-link"
      >
        <img
          src={darkLogoSrc}
          alt="Open Mercato"
          className="omd-logo-img omd-logo-img--light"
          width={141}
          height={36}
        />
        <img
          src={lightLogoSrc}
          alt="Open Mercato"
          className="omd-logo-img omd-logo-img--dark"
          width={141}
          height={36}
        />
      </a>
      <Link to="/" className="omd-navbar-docs-link">
        Docs
      </Link>
    </div>
  );
}
