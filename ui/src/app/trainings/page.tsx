'use client';

// DUAL BUILD: the completed trainings, in the Jobs explorer. Everything not finished (running,
// queued, stopped part way, never started, failed) is on the Unfinished page (/jobs).
import JobsTable from '@/components/JobsTable';
import { TopBar, MainContent } from '@/components/layout';
import Link from 'next/link';

export default function Trainings() {
  return (
    <>
      <TopBar>
        <div>
          <h1 className="text-base sm:text-lg">Completed</h1>
        </div>
        <div className="flex-1"></div>
        <div>
          <Link
            href="/jobs/new"
            className="text-white bg-slate-600 px-2 sm:px-3 py-1 rounded-md text-sm sm:text-base whitespace-nowrap"
          >
            <span className="sm:hidden">+ New Job</span>
            <span className="hidden sm:inline">New Training Job</span>
          </Link>
        </div>
      </TopBar>
      {/* the page doesn't scroll; the list scrolls in its own card */}
      <MainContent className="overflow-hidden">
        <JobsTable view="trainings" />
      </MainContent>
    </>
  );
}
