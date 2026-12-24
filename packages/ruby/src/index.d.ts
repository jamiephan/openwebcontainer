import type { LanguagePackage } from '@openwebcontainer/nodejs';

export interface RubyOptions {
  /** URL of the package's `launcher.js`. */
  launcherUrl?: string;
  /** URL of `ruby.wasm.gz`, CRuby with its standard library. */
  wasmUrl?: string;
  /** Where `gem install` and `bundle install` put gems (default `/home/.gem/ruby/4.0.0`). */
  gemHome?: string;
}

/** `ruby`, `irb`, `gem`, `bundle`, `rake` and `erb` in the container. */
export function ruby(options?: RubyOptions): LanguagePackage;
export default ruby;
