interface CalendarEventOptions {
  description?: string;
  location?: string;
  guests?: string;
  sendInvites?: boolean;
  visibility?: GoogleAppsScript.Calendar.Visibility;
  guestsCanModify?: boolean;
  guestsCanInviteOthers?: boolean;
  guestsCanSeeOtherGuests?: boolean;
}

/**
 * Resolve the Calendar Advanced Service (Google Calendar API v3).
 * The manifest's `userSymbol` may be "CalendarAdvanced" (preferred, avoids clashing with a
 * `Calendar` entry type when bundled) or the default "Calendar"; look the symbol up at runtime
 * rather than referencing a bare `Calendar` identifier.
 */
function getAdvancedCalendar(): GoogleAppsScript.Calendar {
  const g = globalThis as unknown as {
    CalendarAdvanced?: GoogleAppsScript.Calendar;
    Calendar?: GoogleAppsScript.Calendar;
  };
  const service = g.CalendarAdvanced ?? g.Calendar;
  if (!service?.Events) {
    throw new Error(
      "Calendar Advanced Service is not enabled. Please enable it in the Apps Script project settings.",
    );
  }
  return service;
}

export class CalendarService {
  private calendar: GoogleAppsScript.Calendar.Calendar;
  private calendarId: string;

  constructor(calendarId: string) {
    try {
      const cal = CalendarApp.getCalendarById(calendarId);
      if (!cal) {
        throw new Error(`Calendar with ID ${calendarId} not found`);
      }
      this.calendar = cal;
      this.calendarId = calendarId;
    } catch (error) {
      console.error(`Failed to initialize calendar with ID ${calendarId}:`, error);
      throw error;
    }
  }

  private static combineDateAndTime(dateBase: Date, timeString: string): Date {
    const combined = new Date(dateBase);
    const [hours, minutes] = timeString.split(":").map(Number);

    if (isNaN(hours) || isNaN(minutes)) {
      throw new Error(`Invalid time format: ${timeString}`);
    }

    combined.setHours(hours, minutes, 0, 0);
    return combined;
  }

  private static formatDateTime(date: Date): string {
    return Utilities.formatDate(date, Session.getScriptTimeZone(), "yyyy-MM-dd'T'HH:mm:ssXXX");
  }

  async createEvent(options: {
    title: string;
    description: string;
    startTime: Date;
    endTime: Date;
    location?: string;
    guests?: string[];
    sendInvites?: boolean;
    recurrenceRules?: string[]; // Changed to accept RRULE strings directly
  }): Promise<string> {
    const eventDate = new Date(options.startTime);
    eventDate.setHours(0, 0, 0, 0);

    const startTimeStr = `${options.startTime.getHours()}:${options.startTime.getMinutes()}`;
    const endTimeStr = `${options.endTime.getHours()}:${options.endTime.getMinutes()}`;

    const startDateTime = CalendarService.combineDateAndTime(eventDate, startTimeStr);
    const endDateTime = CalendarService.combineDateAndTime(eventDate, endTimeStr);

    // If recurrence rules are provided, use Calendar Advanced Service API
    if (options.recurrenceRules && options.recurrenceRules.length > 0) {
      return this.createRecurringEventWithAdvancedAPI(
        options.title,
        options.description,
        startDateTime,
        endDateTime,
        options.location,
        options.guests,
        options.recurrenceRules,
        options.sendInvites ?? true,
      );
    }

    // For one-time events, use the simple CalendarApp API
    const eventOptions: CalendarEventOptions = {
      description: options.description,
      location: options.location,
      guests: options.guests?.join(","),
      sendInvites: options.sendInvites ?? true,
      visibility: CalendarApp.Visibility.DEFAULT,
      guestsCanModify: true,
      guestsCanInviteOthers: true,
      guestsCanSeeOtherGuests: true,
    };

    const event = this.calendar.createEvent(options.title, startDateTime, endDateTime, eventOptions);
    event.addEmailReminder(14400);
    event.setGuestsCanInviteOthers(true);
    event.setVisibility(CalendarApp.Visibility.DEFAULT);

    return event.getId();
  }

  /**
   * Creates a recurring event using the Calendar Advanced Service (Google Calendar API v3)
   * This creates a SINGLE event with recurrence rules, not multiple individual events
   */
  private createRecurringEventWithAdvancedAPI(
    title: string,
    description: string,
    startDateTime: Date,
    endDateTime: Date,
    location?: string,
    guests?: string[],
    recurrenceRules?: string[],
    sendInvites: boolean = true,
  ): string {
    // Create event using Calendar Advanced Service
    const event: GoogleAppsScript.Calendar.Schema.Event = {
      summary: title,
      description: description,
      location: location,
      start: {
        dateTime: CalendarService.formatDateTime(startDateTime),
        timeZone: Session.getScriptTimeZone(),
      },
      end: {
        dateTime: CalendarService.formatDateTime(endDateTime),
        timeZone: Session.getScriptTimeZone(),
      },
      recurrence: recurrenceRules,
      attendees: guests?.map((email) => ({ email })),
      reminders: {
        useDefault: false,
        overrides: [
          { method: "email", minutes: 14400 }, // 10 days before
        ],
      },
      guestsCanModify: true,
      guestsCanInviteOthers: true,
      guestsCanSeeOtherGuests: true,
      visibility: "default",
    };

    try {
      const createdEvent = getAdvancedCalendar().Events!.insert(event, this.calendarId, {
        sendUpdates: sendInvites ? "all" : "none",
      });

      if (!createdEvent || !createdEvent.id) {
        throw new Error("Failed to create recurring event - no ID returned");
      }

      console.log(`Created recurring event with ID: ${createdEvent.id}`);
      return createdEvent.id;
    } catch (error) {
      console.error("Error creating recurring event with Advanced API:", error);
      throw error;
    }
  }

  async updateEvent(
    eventId: string,
    options: {
      title?: string;
      description?: string;
      startTime?: Date;
      endTime?: Date;
      location?: string;
      guests?: string[];
    },
  ): Promise<void> {
    const event = this.calendar.getEventById(eventId);
    if (!event) {
      console.warn(`Event with ID ${eventId} not found in calendar ${this.calendar.getName()}.`);
      return;
    }

    if (options.title) event.setTitle(options.title);
    if (options.description) event.setDescription(options.description);
    if (options.startTime && options.endTime) {
      event.setTime(options.startTime, options.endTime);
    }
    if (options.location) event.setLocation(options.location);
    if (options.guests) {
      this.syncGuests(eventId, event, options.guests);
    }
  }

  /**
   * Make the event's guest list match `guests`. Uses the Advanced Calendar API when available so
   * newly added guests receive an invitation email (CalendarApp.addGuest does not send one).
   */
  private syncGuests(
    eventId: string,
    event: GoogleAppsScript.Calendar.CalendarEvent,
    guests: string[],
  ): void {
    const wanted = [...new Set(guests.map((g) => g.trim().toLowerCase()).filter(Boolean))];
    const guestList = event.getGuestList();
    const current = guestList.map((g) => g.getEmail().toLowerCase());
    const unchanged = wanted.length === current.length && wanted.every((email) => current.includes(email));
    if (unchanged) return;

    try {
      const existing = new Map(
        guestList.map((g) => [g.getEmail().toLowerCase(), g.getGuestStatus().toString()]),
      );
      getAdvancedCalendar().Events!.patch(
        {
          attendees: wanted.map((email) => {
            // preserve existing RSVP state
            const status = existing.get(email);
            return status ? { email, responseStatus: CalendarService.toResponseStatus(status) } : { email };
          }),
        },
        this.calendarId,
        eventId.replace(/@google\.com$/, ""),
        { sendUpdates: "all" },
      );
    } catch (error) {
      console.warn(
        `Advanced Calendar API guest sync failed for ${eventId}, falling back to CalendarApp:`,
        error,
      );
      current.forEach((email) => {
        if (!wanted.includes(email)) event.removeGuest(email);
      });
      wanted.forEach((email) => {
        if (!current.includes(email)) event.addGuest(email);
      });
    }
  }

  private static toResponseStatus(guestStatus: string): string {
    switch (guestStatus) {
      case "YES":
        return "accepted";
      case "NO":
        return "declined";
      case "MAYBE":
        return "tentative";
      default:
        return "needsAction";
    }
  }

  /**
   * Update a recurring series, or turn a single event into one. CalendarApp's `setTime` would drop
   * the recurrence, so this goes through the Advanced Calendar API. Guests are only emailed when the
   * guest list or the dates change.
   */
  async updateEventSeries(
    eventId: string,
    options: {
      title?: string;
      description?: string;
      startTime: Date;
      endTime: Date;
      location?: string;
      guests?: string[];
      recurrenceRules: string[];
    },
  ): Promise<void> {
    const events = getAdvancedCalendar().Events!;
    const id = CalendarService.toApiEventId(eventId);
    const existing = events.get(this.calendarId, id);

    const patch: GoogleAppsScript.Calendar.Schema.Event = {};
    if (options.title) patch.summary = options.title;
    if (options.description) patch.description = options.description;
    if (options.location) patch.location = options.location;

    const datesChanged =
      !CalendarService.isSameTime(existing.start?.dateTime, options.startTime) ||
      !CalendarService.isSameTime(existing.end?.dateTime, options.endTime) ||
      (existing.recurrence ?? []).join("\n") !== options.recurrenceRules.join("\n");
    if (datesChanged) {
      const timeZone = Session.getScriptTimeZone();
      patch.start = { dateTime: CalendarService.formatDateTime(options.startTime), timeZone };
      patch.end = { dateTime: CalendarService.formatDateTime(options.endTime), timeZone };
      patch.recurrence = options.recurrenceRules;
    }

    let guestsChanged = false;
    if (options.guests) {
      const wanted = [...new Set(options.guests.map((g) => g.trim().toLowerCase()).filter(Boolean))];
      const current = new Map((existing.attendees ?? []).map((a) => [(a.email ?? "").toLowerCase(), a]));
      guestsChanged = wanted.length !== current.size || wanted.some((email) => !current.has(email));
      // Reuse existing attendee records to preserve their RSVPs
      if (guestsChanged) patch.attendees = wanted.map((email) => current.get(email) ?? { email });
    }

    events.patch(patch, this.calendarId, id, {
      sendUpdates: datesChanged || guestsChanged ? "all" : "none",
    });
  }

  private static isSameTime(current: string | undefined, wanted: Date): boolean {
    return current !== undefined && new Date(current).getTime() === wanted.getTime();
  }

  /** Delete a recurring series as a whole, notifying its guests once. */
  async deleteSeries(eventId: string): Promise<void> {
    getAdvancedCalendar().Events!.remove(this.calendarId, CalendarService.toApiEventId(eventId), {
      sendUpdates: "all",
    });
  }

  /** CalendarApp event IDs carry an "@google.com" suffix that the Advanced API does not accept. */
  private static toApiEventId(eventId: string): string {
    return eventId.replace(/@google\.com$/, "");
  }

  async deleteEvent(eventId: string): Promise<void> {
    const event = this.calendar.getEventById(eventId);
    if (event) {
      event.deleteEvent();
    }
  }

  /**
   * Gets all instances of a recurring event series
   * Returns array of objects with eventId and start date for each instance
   */
  async getEventInstances(
    recurringEventId: string,
  ): Promise<Array<{ eventId: string; start: Date; end: Date }>> {
    try {
      // Get all instances of the recurring event
      const instances = getAdvancedCalendar().Events!.instances(this.calendarId, recurringEventId, {
        maxResults: 500,
        timeMin: new Date().toISOString(), // Only future/current instances
      });

      if (!instances || !instances.items) {
        console.log(`No instances found for event ${recurringEventId}`);
        return [];
      }

      const result: Array<{ eventId: string; start: Date; end: Date }> = [];

      for (const instance of instances.items) {
        if (instance.id && instance.start && instance.end) {
          const startDate = instance.start.dateTime
            ? new Date(instance.start.dateTime)
            : new Date(instance.start.date!);
          const endDate = instance.end.dateTime
            ? new Date(instance.end.dateTime)
            : new Date(instance.end.date!);

          result.push({
            eventId: instance.id,
            start: startDate,
            end: endDate,
          });
        }
      }

      console.log(`Found ${result.length} instances for recurring event ${recurringEventId}`);
      return result;
    } catch (error) {
      console.error(`Error getting event instances for ${recurringEventId}:`, error);
      return [];
    }
  }

  /**
   * Deletes all instances of a recurring event series using the Advanced Calendar API
   */
  async deleteEventSeries(recurringEventId: string): Promise<number> {
    try {
      const events = getAdvancedCalendar().Events!;

      // Get all instances of the recurring event
      const instances = events.instances(this.calendarId, recurringEventId, {
        maxResults: 500,
      });

      if (!instances || !instances.items) {
        console.log(`No instances found for event ${recurringEventId}`);
        return 0;
      }

      let deletedCount = 0;
      for (const instance of instances.items) {
        if (instance.id) {
          try {
            events.remove(this.calendarId, instance.id);
            deletedCount++;
          } catch (error) {
            console.error(`Error deleting instance ${instance.id}:`, error);
          }
        }
      }

      console.log(`Deleted ${deletedCount} instances of event ${recurringEventId}`);
      return deletedCount;
    } catch (error) {
      console.error(`Error deleting event series ${recurringEventId}:`, error);
      // Fall back to simple delete
      await this.deleteEvent(recurringEventId);
      return 1;
    }
  }
}
