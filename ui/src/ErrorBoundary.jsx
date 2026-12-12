import { Component } from 'react'

// The one class component in the UI, on purpose: React 18 only lets a class
// catch render errors. Without it, any thrown render unmounts the whole tree
// and leaves a blank dark page with nothing to say what happened.
export default class ErrorBoundary extends Component {
  constructor(props) {
    super(props)
    this.state = { error: null }
  }

  static getDerivedStateFromError(error) {
    return { error }
  }

  componentDidCatch(error, info) {
    console.error('UI crashed', error, info?.componentStack)
  }

  render() {
    const { error } = this.state
    if (!error) return this.props.children

    return (
      <div className="flex items-center justify-center h-screen bg-bg px-6">
        <div className="max-w-md text-center">
          <h1 className="text-lg font-semibold text-neutral-200 mb-2">Something went wrong</h1>
          <p className="text-neutral-500 text-sm mb-4">
            The page hit an error and stopped drawing. Your WhatsApp link and data are fine.
            Reloading usually fixes it.
          </p>
          <pre className="text-left text-[11px] text-red-300/80 bg-neutral-900 border border-neutral-800 rounded-lg p-3 mb-5 overflow-auto max-h-40 whitespace-pre-wrap break-words">
            {String(error?.message || error)}
          </pre>
          <button
            onClick={() => window.location.reload()}
            className="bg-accent hover:bg-emerald-400 text-black px-5 py-2.5 rounded-lg text-sm font-medium transition-all"
          >
            Reload
          </button>
        </div>
      </div>
    )
  }
}
