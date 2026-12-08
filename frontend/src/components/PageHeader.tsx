import type { ReactNode } from "react";

interface PageHeaderProps {
  title: string;
  subtitle?: string;
  center?: ReactNode;
  actions?: ReactNode;
  toolbar?: boolean;
}

export function PageHeader({ title, subtitle, center, actions, toolbar }: PageHeaderProps) {
  return (
    <div className={`page-header${toolbar ? " page-header--toolbar" : ""}`}>
      <div className="page-header__heading">
        <h1 className="page-header__title">{title}</h1>
        {subtitle ? <p className="page-header__subtitle">{subtitle}</p> : null}
      </div>
      {center ? <div className="page-header__center">{center}</div> : null}
      {actions ? <div className="page-header__actions">{actions}</div> : null}
    </div>
  );
}
