import { ApiProperty } from '@nestjs/swagger';

export class PortalDashboardAlertDto {
    @ApiProperty()
    id: string;

    @ApiProperty({ enum: ['info', 'warning', 'error', 'success'] })
    type: string;

    @ApiProperty()
    title: string;

    @ApiProperty()
    message: string;

    @ApiProperty({ required: false })
    actionLabel?: string;

    @ApiProperty({ required: false })
    actionUrl?: string;
}

export class PortalAnnouncementDto {
    @ApiProperty()
    id: string;

    @ApiProperty()
    title: string;

    @ApiProperty()
    preview: string;

    @ApiProperty()
    date: Date;

    @ApiProperty()
    isRead: boolean;
}

export class PortalGuidebookDto {
    @ApiProperty()
    label: string;

    @ApiProperty()
    url: string;
}

export class PortalApplicationSummaryDto {
    @ApiProperty()
    id: string;

    @ApiProperty()
    programName: string;

    @ApiProperty()
    status: string;

    @ApiProperty()
    category: string;
    
    @ApiProperty({ description: 'Indicates if category switching is allowed' })
    canSwitchCategory: boolean;

    @ApiProperty({ required: false, description: 'Explains why category switching is unavailable' })
    switchCategoryMessage?: string;

    @ApiProperty({
        required: false,
        description:
            'When category switching is locked because of a specific processing/paid registration invoice, this is that invoice id so the UI can deep-link to the payment detail page.',
    })
    switchCategoryBlockingInvoiceId?: string;

    @ApiProperty({
        required: false,
        description:
            'True when Fully Funded registration has closed (an FF tier exists but all its validity windows have ended). The UI uses this to show an informational popup instead of switching to Fully Funded.',
    })
    fullyFundedRegistrationClosed?: boolean;

    @ApiProperty({
        description:
            "True when the application's program has ended (completed or cancelled); it is no longer in any selection.",
    })
    isProgramClosed: boolean;

    @ApiProperty()
    progress: number;

    @ApiProperty()
    currentStep: string;

    @ApiProperty({ required: false })
    daysUntilDeadline?: number;

    @ApiProperty({
        required: false,
        description:
            'ISO deadline used by the "submit your application form" reminder popup: the end of the registration window for THIS application\'s own category, or the program applicationDeadline when that category has no configured window (including when the application has no category yet). Absent once that deadline has passed, so the popup never shows a date in the past.',
    })
    submissionDeadline?: string;

    @ApiProperty({
        required: false,
        nullable: true,
        description:
            'Secondary hint: the close date of the OTHER registration category (fully_funded for a self funded application and vice versa), present only while that category\'s window is active now, i.e. a switch is still possible. Null otherwise. Never replaces submissionDeadline.',
        example: { category: 'fully_funded', deadline: '2026-10-01T16:59:59.000Z' },
    })
    alternateCategoryDeadline?: { category: 'fully_funded' | 'self_funded'; deadline: string } | null;

    @ApiProperty({ required: false, type: [PortalGuidebookDto] })
    guidebooks?: PortalGuidebookDto[];

    @ApiProperty({
        description:
            'Submission progress. formComplete is only computed while the application is a draft; a submitted application reports formComplete and registrationFeePaid as true.',
        example: { formComplete: true, registrationFeePaid: false, submitted: false },
    })
    submissionChecklist: { formComplete: boolean; registrationFeePaid: boolean; submitted: boolean };

    @ApiProperty({
        description:
            'True when the application is a draft that can no longer be submitted: the program deadline has passed (server time), or its own category\'s registration windows have all ended and the registration fee is unpaid. Submitted applications are never closed.',
    })
    isSubmissionClosed: boolean;

    @ApiProperty({
        nullable: true,
        enum: ['awarded', 'not_awarded'],
        description: 'Fully-funded selection result. Embargoed: null until the program\'s fundingResultsAnnouncedAt is set and has passed (server time), even if admins already recorded one.',
    })
    fundingDecision: 'awarded' | 'not_awarded' | null;

    @ApiProperty({
        nullable: true,
        description: 'ISO date the program\'s FF results were (or will be) emailed; null when not set.',
    })
    fundingResultsAnnouncedAt: string | null;
}

export class PortalDashboardMoneyDto {
    @ApiProperty()
    amount: number;

    @ApiProperty()
    currency: string;
}

export class PortalDashboardStatsDto {
    @ApiProperty()
    applicationsCount: number;

    @ApiProperty()
    completedProgramsCount: number;

    @ApiProperty()
    certificatesCount: number;

    @ApiProperty({ type: PortalDashboardMoneyDto })
    totalRequired: PortalDashboardMoneyDto;
}

export class PortalDashboardResponseDto {
    @ApiProperty()
    greeting: string;

    @ApiProperty({ required: false, type: PortalApplicationSummaryDto })
    activeApplication: PortalApplicationSummaryDto | null;

    @ApiProperty({ type: [PortalDashboardAlertDto] })
    alerts: PortalDashboardAlertDto[];

    @ApiProperty({ type: [PortalAnnouncementDto] })
    recentAnnouncements: PortalAnnouncementDto[];
    
    @ApiProperty({ required: false, description: 'Quick stats for the user', type: PortalDashboardStatsDto })
    stats?: PortalDashboardStatsDto;
}
