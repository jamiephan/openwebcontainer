export interface Greeting {
  message: string;
  at: Date;
}

export const greet = (name: string): Greeting => ({ message: `Hello from ${name}`, at: new Date() });
